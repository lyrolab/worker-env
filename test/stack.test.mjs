import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { once } from "node:events"
import { createServer } from "node:net"
import { freePort } from "../src/process.mjs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { capture } from "../src/process.mjs"
import {
  StackError,
  driftedServices,
  ensureStack,
  resolveRef,
  servicesDown,
  stackDir,
  syncCheckout,
  withStackLock,
} from "../src/stack.mjs"

const dirs = []
const tempDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "worker-env-stack-")))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function git(cwd, ...args) {
  const result = capture("git", ["-C", cwd, ...args])
  assert.ok(result.ok, result.stderr)
  return result.stdout
}

function commit(repo, files) {
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(repo, name), text)
  git(repo, "add", ".")
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c")
  return git(repo, "rev-parse", "HEAD")
}

// An origin with a main branch and a clone of it, like a worker checkout.
function repos() {
  const origin = tempDir()
  git(origin, "init", "-q", "-b", "main")
  commit(origin, { "compose.yml": "v1\n" })
  const clone = tempDir()
  rmSync(clone, { recursive: true })
  assert.ok(capture("git", ["clone", "-q", origin, clone]).ok)
  return { origin, clone }
}

describe("resolveRef", () => {
  test("fetches a remote ref before resolving it", () => {
    const { origin, clone } = repos()
    const second = commit(origin, { "compose.yml": "v2\n" })
    assert.equal(
      resolveRef(clone, "origin/main", () => {}),
      second,
    )
  })

  test("falls back to the local copy when the fetch fails", () => {
    const { origin, clone } = repos()
    const local = git(clone, "rev-parse", "origin/main")
    rmSync(origin, { recursive: true })
    const logs = []
    assert.equal(
      resolveRef(clone, "origin/main", (line) => logs.push(line)),
      local,
    )
    assert.match(logs[0], /Could not fetch origin\/main, using the local copy/)
  })

  test("refuses a ref that is not a commit", () => {
    const { clone } = repos()
    assert.throws(() => resolveRef(clone, "origin/nope", () => {}), StackError)
  })
})

describe("syncCheckout", () => {
  test("checks the ref out once, then moves it, whatever the checkout's branch has", () => {
    const { origin, clone } = repos()
    commit(clone, { "compose.yml": "branch edit\n" })
    const dir = join(tempDir(), "stacks", "my-app")
    mkdirSync(join(dir, ".."), { recursive: true })

    const first = resolveRef(clone, "origin/main", () => {})
    syncCheckout(clone, dir, first)
    assert.equal(readFileSync(join(dir, "compose.yml"), "utf8"), "v1\n")

    const second = commit(origin, { "compose.yml": "v2\n" })
    syncCheckout(
      clone,
      dir,
      resolveRef(clone, "origin/main", () => {}),
    )
    assert.equal(git(dir, "rev-parse", "HEAD"), second)
    assert.equal(readFileSync(join(dir, "compose.yml"), "utf8"), "v2\n")
  })

  test("replaces a directory that is not the stack checkout", () => {
    const { clone } = repos()
    const dir = join(tempDir(), "my-app")
    mkdirSync(dir)
    writeFileSync(join(dir, "leftover"), "")
    syncCheckout(clone, dir, git(clone, "rev-parse", "origin/main"))
    assert.ok(!existsSync(join(dir, "leftover")))
    assert.equal(readFileSync(join(dir, "compose.yml"), "utf8"), "v1\n")
  })
})

describe("withStackLock", () => {
  test("runs one holder at a time and releases on failure", async () => {
    const lock = join(tempDir(), "stacks", "my-app.lock")
    const order = []
    const hold = (name, ms) =>
      withStackLock(lock, async () => {
        order.push(`${name} in`)
        await new Promise((done) => setTimeout(done, ms))
        order.push(`${name} out`)
      })
    await Promise.all([hold("a", 300), hold("b", 0)])
    assert.deepEqual(order, ["a in", "a out", "b in", "b out"])

    await assert.rejects(
      withStackLock(lock, async () => {
        throw new Error("boom")
      }),
      /boom/,
    )
    assert.ok(!existsSync(lock))
  })

  test("takes over a lock whose holder died", async () => {
    const lock = join(tempDir(), "my-app.lock")
    mkdirSync(lock)
    writeFileSync(join(lock, "owner"), "999999999")
    assert.equal(await withStackLock(lock, async () => "ran", 2000), "ran")
  })
})

test("stacks live in the worker-env cache directory", () => {
  assert.equal(
    stackDir("my-app", { XDG_CACHE_HOME: "/xdg" }),
    "/xdg/worker-env/stacks/my-app",
  )
})

// Runs real containers; skipped unless WORKER_ENV_TEST_COMPOSE is set.
describe(
  "ensureStack with Docker",
  { skip: !process.env.WORKER_ENV_TEST_COMPOSE },
  () => {
    const project = `worker-env-test-${process.pid}`
    const service = (command) =>
      `services:\n  box:\n    image: busybox:1.36\n    command: ${command}\n    stop_grace_period: 1s\n`
    const docker = (...args) => capture("docker", args)
    const container = () =>
      docker(
        "ps",
        "--all",
        "--filter",
        `label=com.docker.compose.project=${project}`,
        "--format",
        "{{.ID}} {{.State}}",
      ).stdout

    after(() => {
      const ids = docker(
        "ps",
        "--all",
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${project}`,
      ).stdout
      if (ids) docker("rm", "--force", ...ids.split("\n"))
    })

    test("creates and restarts the stack, and reports drift without recreating", async () => {
      const { origin, clone } = repos()
      commit(origin, { "compose.yml": service("sleep 3600") })
      const cache = tempDir()
      const stack = { compose: "compose.yml", project, ref: "origin/main" }
      const run = (logs = []) =>
        ensureStack({
          root: clone,
          stack,
          log: (line) => logs.push(line),
          env: { XDG_CACHE_HOME: cache },
        })

      await run()
      const [id, state] = container().split(" ")
      assert.equal(state, "running")

      docker("stop", id)
      await run()
      assert.equal(container(), `${id} running`)

      commit(origin, { "compose.yml": service("sleep 7200") })
      const dir = stackDir(project, { XDG_CACHE_HOME: cache })
      const logs = []
      await run(logs)
      assert.equal(container(), `${id} running`, "never recreated")
      assert.deepEqual(driftedServices(dir, stack), ["box"])
      assert.match(
        logs.at(-1),
        /Shared box run from another definition than origin\/main/,
      )
    })

    test("starts a one-shot service with the service it depends on, not alone", async () => {
      const { origin, clone } = repos()
      const port = await freePort()
      commit(origin, {
        "compose.yml": [
          "services:",
          "  web:",
          "    image: busybox:1.36",
          "    command: httpd -f -p 80",
          "    stop_grace_period: 1s",
          "    ports:",
          `      - "127.0.0.1:${port}:80"`,
          "  seed:",
          "    image: busybox:1.36",
          '    command: "true"',
          "    depends_on: [web]",
          "",
        ].join("\n"),
      })
      const cache = tempDir()
      const stack = { compose: "compose.yml", project, ref: "origin/main" }
      const dir = stackDir(project, { XDG_CACHE_HOME: cache })
      const run = () =>
        ensureStack({
          root: clone,
          stack,
          log: () => {},
          env: { XDG_CACHE_HOME: cache },
        })
      await run()
      assert.deepEqual(await servicesDown(dir, stack), [])
      const seeds = () =>
        docker(
          "ps",
          "--all",
          "--filter",
          `label=com.docker.compose.project=${project}`,
          "--filter",
          "label=com.docker.compose.service=seed",
          "--format",
          "{{.State}} {{.Status}}",
        ).stdout
      assert.match(seeds(), /^exited Exited \(0\)/)
      await run()
      assert.match(seeds(), /^exited Exited \(0\)/, "not rerun while web is up")
      docker(
        "rm",
        "--force",
        ...docker(
          "ps",
          "--all",
          "--quiet",
          "--filter",
          `label=com.docker.compose.project=${project}`,
        ).stdout.split("\n"),
      )
    })

    test("leaves a service alone when something else serves its ports", async () => {
      const server = createServer().listen(0, "127.0.0.1")
      await once(server, "listening")
      const { port } = server.address()
      try {
        const { origin, clone } = repos()
        commit(origin, {
          "compose.yml": `services:\n  web:\n    image: busybox:1.36\n    command: httpd -f -p 80\n    ports:\n      - "${port}:80"\n`,
        })
        const cache = tempDir()
        const stack = { compose: "compose.yml", project, ref: "origin/main" }
        const dir = stackDir(project, { XDG_CACHE_HOME: cache })
        await ensureStack({
          root: clone,
          stack,
          log: () => {},
          env: { XDG_CACHE_HOME: cache },
        })
        assert.deepEqual(await servicesDown(dir, stack), [])
        assert.equal(
          docker(
            "ps",
            "--all",
            "--quiet",
            "--filter",
            `label=com.docker.compose.project=${project}`,
            "--filter",
            "label=com.docker.compose.service=web",
          ).stdout,
          "",
          "no container created",
        )
        server.close()
        await once(server, "close")
        assert.deepEqual(await servicesDown(dir, stack), ["web"])
      } finally {
        server.close()
      }
    })
  },
)
