import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, beforeEach, describe, test } from "node:test"
import { capture, freePort } from "../src/process.mjs"
import {
  driftedServices,
  elsewhere,
  ensureStack,
  listenerUids,
  readOwners,
  recordOwners,
  remoteKey,
  servicesDown,
  stackDir,
  syncStack,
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
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true })
    writeFileSync(join(repo, name), text)
  }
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

describe("syncStack", () => {
  const stack = () => join(tempDir(), "stacks", "my-app")

  test("clones the ref, then follows it, whatever the checkout's branch has", () => {
    const { origin, clone } = repos()
    commit(clone, { "compose.yml": "branch edit\n" })
    const dir = stack()
    assert.equal(
      syncStack(clone, dir, "origin/main", () => {}),
      git(origin, "rev-parse", "HEAD"),
    )
    assert.equal(readFileSync(join(dir, "compose.yml"), "utf8"), "v1\n")

    const second = commit(origin, { "compose.yml": "v2\n" })
    assert.equal(
      syncStack(clone, dir, "origin/main", () => {}),
      second,
    )
    assert.equal(readFileSync(join(dir, "compose.yml"), "utf8"), "v2\n")
  })

  test("works from any clone and outlives the one that created it", () => {
    const { origin, clone } = repos()
    const dir = stack()
    syncStack(clone, dir, "origin/main", () => {})
    rmSync(clone, { recursive: true })
    const other = tempDir()
    rmSync(other, { recursive: true })
    assert.ok(capture("git", ["clone", "-q", origin, other]).ok)
    const second = commit(origin, { "compose.yml": "v2\n" })
    assert.equal(
      syncStack(other, dir, "origin/main", () => {}),
      second,
    )
  })

  test("uses the last fetched copy when the fetch fails", () => {
    const { origin, clone } = repos()
    const dir = stack()
    const first = syncStack(clone, dir, "origin/main", () => {})
    rmSync(origin, { recursive: true })
    const logs = []
    assert.equal(
      syncStack(clone, dir, "origin/main", (line) => logs.push(line)),
      first,
    )
    assert.match(
      logs[0],
      /Could not fetch origin\/main, using the last fetched copy/,
    )
  })

  test("refuses a ref that is not a remote branch", () => {
    const { clone } = repos()
    assert.throws(
      () => syncStack(clone, stack(), "main", () => {}),
      /must name a branch of a remote/,
    )
    assert.throws(
      () => syncStack(clone, stack(), "origin/nope", () => {}),
      /origin\/nope is not a branch/,
    )
  })

  test("never deletes a directory it did not clone, nor a clone of another repository", () => {
    const { clone } = repos()
    const dir = stack()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "data"), "kept")
    assert.throws(
      () => syncStack(clone, dir, "origin/main", () => {}),
      /is not a git clone/,
    )
    assert.equal(readFileSync(join(dir, "data"), "utf8"), "kept")

    const other = repos()
    const used = stack()
    syncStack(other.clone, used, "origin/main", () => {})
    assert.throws(
      () => syncStack(clone, used, "origin/main", () => {}),
      /is a clone of .*, not /,
    )
  })

  test("refuses a linked worktree in place of a clone", () => {
    const { clone } = repos()
    const dir = stack()
    mkdirSync(dirname(dir), { recursive: true })
    git(clone, "worktree", "add", "-q", "--detach", dir)
    assert.throws(
      () => syncStack(clone, dir, "origin/main", () => {}),
      /is a linked git worktree/,
    )
  })

  test("names one repository whatever the URL form", () => {
    const key = remoteKey("https://github.com/lyrolab/example")
    assert.equal(remoteKey("git@github.com:lyrolab/example.git"), key)
    assert.equal(remoteKey("ssh://git@github.com/lyrolab/example.git"), key)
    assert.equal(remoteKey("https://GitHub.com/lyrolab/example/"), key)
    assert.notEqual(remoteKey("https://github.com/LyroLab/Example"), key)
    assert.notEqual(
      remoteKey("ssh://git@github.com:2222/lyrolab/example.git"),
      remoteKey("ssh://git@github.com/lyrolab/example.git"),
    )
    assert.notEqual(remoteKey("https://github.com/lyrolab/other"), key)
  })
})

test("an explicit ref defines the stack in CI too", async () => {
  const { origin, clone } = repos()
  git(origin, "checkout", "-q", "-b", "release")
  const released = commit(origin, { "compose.yml": "released\n" })
  const env = { CI: "true", XDG_CACHE_HOME: tempDir() }
  // "released" is no compose file: nothing starts, with or without Docker.
  const start = (stack) =>
    ensureStack({ root: clone, stack, env, log: () => {} }).catch(() => {})
  await start({
    compose: "compose.yml",
    project: "named",
    ref: "origin/release",
  })
  assert.equal(git(stackDir("named", env), "rev-parse", "HEAD"), released)
  await start({ compose: "compose.yml", project: "unnamed" })
  assert.ok(!existsSync(stackDir("unnamed", env)), "the checkout is used")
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
    assert.equal(await withStackLock(lock, async () => "ran", 1), "ran")
  })

  test("a holder killed by SIGKILL leaves no stale lock", async () => {
    const lock = join(tempDir(), "my-app.lock")
    const holder = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { withStackLock } from ${JSON.stringify(new URL("../src/stack.mjs", import.meta.url).href)}
         await withStackLock(${JSON.stringify(lock)}, async () => { console.log("held"); await new Promise(() => {}) })`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    )
    await once(holder.stdout, "data")
    await assert.rejects(
      withStackLock(lock, async () => {}, 0),
      /Timed out/,
    )
    holder.kill("SIGKILL")
    await once(holder, "exit")
    assert.equal(await withStackLock(lock, async () => "ran", 5), "ran")
  })
})

test("a down service whose data lives in another user's daemon is not started here", () => {
  const owners = { db: 1101, cache: 1004, web: 1101 }
  assert.deepEqual(
    elsewhere({
      down: ["db", "cache", "web", "mail"],
      owners,
      me: 1004,
      hasContainer: (service) => service === "web",
    }),
    ["db"],
  )
})

test("recording owners opens only the directories it creates", () => {
  const home = tempDir()
  chmodSync(home, 0o755)
  const dir = join(home, "owners", "my-app")
  recordOwners(dir, { db: 1101 }, () => {})
  recordOwners(dir, { cache: 1004 }, () => {})
  assert.deepEqual(readOwners(dir), { db: 1101, cache: 1004 })
  assert.equal(statSync(home).mode & 0o7777, 0o755)
  assert.equal(statSync(join(home, "owners")).mode & 0o7777, 0o1777)
  assert.equal(statSync(dir).mode & 0o7777, 0o1777)
})

test("an owner record is readable by every user whatever the umask", () => {
  const dir = join(tempDir(), "my-app")
  const previous = process.umask(0o077)
  try {
    recordOwners(dir, { db: 1101 }, () => {})
  } finally {
    process.umask(previous)
  }
  const [file] = readdirSync(dir)
  assert.equal(statSync(join(dir, file)).mode & 0o777, 0o644)
})

test("each user's record is its own file, and the latest observation wins", () => {
  const dir = tempDir()
  writeFileSync(
    join(dir, "1101.json"),
    JSON.stringify({
      db: { uid: 1101, at: "2026-12-01T00:00:00.000Z" },
      cache: { uid: 1101, at: "2026-12-03T00:00:00.000Z" },
    }),
  )
  writeFileSync(
    join(dir, "1004.json"),
    JSON.stringify({ db: { uid: 1004, at: "2026-12-02T00:00:00.000Z" } }),
  )
  writeFileSync(join(dir, "notes.txt"), "ignored")
  writeFileSync(join(dir, "1.json"), "null")
  writeFileSync(join(dir, "2.json"), JSON.stringify({ db: null, cache: {} }))
  assert.deepEqual(readOwners(dir), { db: 1004, cache: 1101 })
  assert.deepEqual(readOwners(join(dir, "missing")), {})
})

test("a record that cannot be written is reported", () => {
  const file = join(tempDir(), "file")
  writeFileSync(file, "")
  const logs = []
  recordOwners(join(file, "my-app"), { db: 1 }, (line) => logs.push(line))
  assert.match(logs[0], /Could not record who serves the shared stack/)
})

test("finds the user listening on a port", async () => {
  const server = createServer().listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    const uids = listenerUids(server.address().port)
    if (process.platform === "linux") assert.deepEqual(uids, [process.getuid()])
    else assert.deepEqual(uids, [])
  } finally {
    server.close()
  }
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

    const removeProject = () => {
      const ids = docker(
        "ps",
        "--all",
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${project}`,
      ).stdout
      if (ids) docker("rm", "--force", ...ids.split("\n"))
      docker("network", "rm", `${project}_default`)
    }
    beforeEach(removeProject)
    after(removeProject)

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
          env: { XDG_CACHE_HOME: cache, WORKER_ENV_STACK_OWNERS_DIR: cache },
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
          env: { XDG_CACHE_HOME: cache, WORKER_ENV_STACK_OWNERS_DIR: cache },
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

    test("starts a down service without its dependency that something else serves", async () => {
      const served = createServer().listen(0, "127.0.0.1")
      await once(served, "listening")
      const port = await freePort()
      try {
        const { origin, clone } = repos()
        commit(origin, {
          "compose.yml": [
            "services:",
            "  db:",
            "    image: busybox:1.36",
            "    command: httpd -f -p 80",
            "    ports:",
            `      - "127.0.0.1:${served.address().port}:80"`,
            "  app:",
            "    image: busybox:1.36",
            "    command: httpd -f -p 80",
            "    stop_grace_period: 1s",
            "    depends_on: [db]",
            "    ports:",
            `      - "127.0.0.1:${port}:80"`,
            "",
          ].join("\n"),
        })
        const cache = tempDir()
        await ensureStack({
          root: clone,
          stack: { compose: "compose.yml", project, ref: "origin/main" },
          log: () => {},
          env: { XDG_CACHE_HOME: cache, WORKER_ENV_STACK_OWNERS_DIR: cache },
        })
        const states = docker(
          "ps",
          "--all",
          "--filter",
          `label=com.docker.compose.project=${project}`,
          "--format",
          '{{.Label "com.docker.compose.service"}} {{.State}}',
        ).stdout
        assert.equal(states, "app running")
      } finally {
        served.close()
        const ids = docker(
          "ps",
          "--all",
          "--quiet",
          "--filter",
          `label=com.docker.compose.project=${project}`,
        ).stdout
        if (ids) docker("rm", "--force", ...ids.split("\n"))
      }
    })

    const setup = async (lines, files = {}) => {
      const { origin, clone } = repos()
      commit(origin, { "compose.yml": [...lines, ""].join("\n"), ...files })
      const cache = tempDir()
      const stack = { compose: "compose.yml", project, ref: "origin/main" }
      const env = { XDG_CACHE_HOME: cache, WORKER_ENV_STACK_OWNERS_DIR: cache }
      return {
        stack,
        dir: stackDir(project, env),
        run: () => ensureStack({ root: clone, stack, log: () => {}, env }),
      }
    }
    const states = (service) =>
      docker(
        "ps",
        "--all",
        "--filter",
        `label=com.docker.compose.project=${project}`,
        "--filter",
        `label=com.docker.compose.service=${service}`,
        "--format",
        "{{.State}}",
      )
        .stdout.split("\n")
        .filter(Boolean)

    test("runs a one-shot to completion before the service that needs it", async () => {
      const port = await freePort()
      const { run } = await setup([
        "services:",
        "  init:",
        "    image: busybox:1.36",
        '    command: "true"',
        "  web:",
        "    image: busybox:1.36",
        "    command: httpd -f -p 80",
        "    stop_grace_period: 1s",
        "    depends_on:",
        "      init:",
        "        condition: service_completed_successfully",
        "    ports:",
        `      - "127.0.0.1:${port}:80"`,
      ])
      await run()
      assert.deepEqual(states("init"), ["exited"])
      assert.deepEqual(states("web"), ["running"])
      const startedAt = () =>
        docker(
          "inspect",
          "--format",
          "{{.State.StartedAt}}",
          `${project}-init-1`,
        ).stdout
      const first = startedAt()
      await run()
      assert.equal(startedAt(), first, "a completed one-shot is not run again")
    })

    test("a retry runs a failed one-shot again before the service that needs it", async () => {
      const db = await freePort()
      const web = await freePort()
      const { run, dir } = await setup(
        [
          "services:",
          "  db:",
          "    image: busybox:1.36",
          "    command: httpd -f -p 80",
          "    stop_grace_period: 1s",
          "    ports:",
          `      - "127.0.0.1:${db}:80"`,
          "  init:",
          "    image: busybox:1.36",
          "    command: sh -c 'test -f /flag/ok'",
          "    volumes:",
          "      - ./flag:/flag",
          "    depends_on: [db]",
          "  web:",
          "    image: busybox:1.36",
          "    command: httpd -f -p 80",
          "    stop_grace_period: 1s",
          "    depends_on:",
          "      init:",
          "        condition: service_completed_successfully",
          "    ports:",
          `      - "127.0.0.1:${web}:80"`,
        ],
        // Committed, or a rootful daemon would create the directory as root.
        { "flag/.keep": "" },
      )
      await assert.rejects(run(), /Shared init did not complete/)
      assert.deepEqual(states("web"), [])
      assert.deepEqual(states("db"), ["running"])
      await assert.rejects(run(), /Shared init did not complete/)
      assert.deepEqual(states("web"), [], "never started past a failed init")
      mkdirSync(join(dir, "flag"), { recursive: true })
      writeFileSync(join(dir, "flag", "ok"), "")
      await run()
      assert.deepEqual(states("web"), ["running"])
    })

    test("a repair keeps the replicas a service runs", async () => {
      const port = await freePort()
      const { run, dir, stack } = await setup([
        "services:",
        "  db:",
        "    image: busybox:1.36",
        "    command: httpd -f -p 80",
        "    stop_grace_period: 1s",
        "    ports:",
        `      - "127.0.0.1:${port}:80"`,
        "  worker:",
        "    image: busybox:1.36",
        "    command: sleep 3600",
        "    stop_grace_period: 1s",
        "    depends_on: [db]",
      ])
      await run()
      const scaled = capture("docker", [
        "compose",
        "-p",
        project,
        "-f",
        join(dir, stack.compose),
        "up",
        "--detach",
        "--no-deps",
        "--scale",
        "worker=2",
        "worker",
      ])
      assert.ok(scaled.ok, scaled.stderr)
      docker(
        "stop",
        ...docker(
          "ps",
          "--quiet",
          "--filter",
          `label=com.docker.compose.project=${project}`,
          "--filter",
          "label=com.docker.compose.service=db",
        ).stdout.split("\n"),
      )
      await run()
      assert.deepEqual(states("db"), ["running"])
      assert.deepEqual(states("worker"), ["running", "running"])
    })

    test("never accepts a container of this daemon that fails its health check", async () => {
      const port = await freePort()
      const { run } = await setup([
        "services:",
        "  web:",
        "    image: busybox:1.36",
        "    command: httpd -f -p 80",
        "    stop_grace_period: 1s",
        "    ports:",
        `      - "127.0.0.1:${port}:80"`,
        "    healthcheck:",
        '      test: ["CMD", "false"]',
        "      interval: 1s",
        "      retries: 1",
        "      start_period: 0s",
      ])
      await assert.rejects(run(), /failed for the shared stack/)
      await assert.rejects(run(), /failed for the shared stack/)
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
          env: { XDG_CACHE_HOME: cache, WORKER_ENV_STACK_OWNERS_DIR: cache },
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
