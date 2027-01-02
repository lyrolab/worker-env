import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { once } from "node:events"
import { connect, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import pg from "pg"
import { passThrough } from "../src/passthrough.mjs"
import { capture, freePort, isAlive, sleep } from "../src/process.mjs"
import { redisCommand, scanKeys } from "../src/redis.mjs"
import { provider } from "../src/resources.mjs"
import { readSets, writeSets } from "../src/sets.mjs"
import {
  fakesRemovalRequest,
  handOverRequest,
  liveSupervisor,
  requestFakesRemoval,
  requestHandOver,
  writeRuntime,
} from "../src/state.mjs"
import {
  checkout,
  removeCheckouts,
  runtime,
  servicePids,
  startWorker,
  waitFor,
  worker,
} from "../support/checkouts.mjs"
import { stubDocker } from "../support/docker.mjs"

const {
  WORKER_ENV_TEST_POSTGRES_URL: POSTGRES,
  WORKER_ENV_TEST_REDIS_URL: REDIS,
  WORKER_ENV_TEST_MONGO: MONGO,
  WORKER_ENV_TEST_TYPESENSE_URL: TYPESENSE,
  WORKER_ENV_TEST_TYPESENSE_API_KEY: TYPESENSE_API_KEY,
} = process.env
const NAME = "modes-app"
const MODES = { FIXTURE_NAME: NAME, FIXTURE_MODES: "1" }
const KEY = { FIXTURE_IMAGES_KEY: "real-key" }

const stubs = []
function stubbedMongo() {
  const mongo = stubDocker()
  stubs.push(mongo)
  return { mongo, env: { ...MODES, ...mongo.env } }
}

after(async () => {
  for (const mongo of stubs) mongo.release()
  await removeCheckouts(MODES)
  for (const mongo of stubs) mongo.remove()
})

async function ok(result) {
  const { code, stdout, stderr } = await result
  assert.equal(code, 0, `${stdout}\n${stderr}`)
  return stdout
}

const images = async (dir) => {
  const response = await fetch(`${runtime(dir).services.api.url}/images`)
  return response.json()
}

// Nothing holds a saved port between two supervisors, so another program may
// take it meanwhile, which the log then tells.
function assertSameOrigin(dir, before) {
  const { port, origin } = before.services.web
  const log = readFileSync(join(dir, ".worker", "supervisor.log"), "utf8")
  if (!log.includes(`Port ${port} of web was taken`))
    assert.equal(runtime(dir).services.web.origin, origin)
}

// The record of a running env, once its supervisor has nothing left to write to it.
async function settledRuntime(dir) {
  await waitFor(() => runtime(dir).idleSince)
  return runtime(dir)
}

// Starts `worker down --fakes` and holds its removal back at the last moment,
// once it has found that nothing runs and before it takes the lock.
async function pausedRemoval(dir, env) {
  const [hook, paused, resume] = ["hook.mjs", "paused", "resume"].map((name) =>
    join(dir, name),
  )
  writeFileSync(
    hook,
    `import { existsSync, writeFileSync } from "node:fs"
if (process.argv[3] === "remove") {
  writeFileSync(${JSON.stringify(paused)}, "")
  const until = Date.now() + 60_000
  while (!existsSync(${JSON.stringify(resume)}) && Date.now() < until)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
}
`,
  )
  const { done } = startWorker(dir, ["down", "--fakes"], {
    ...env,
    NODE_OPTIONS: `--import=${hook}`,
  })
  await waitFor(() => existsSync(paused))
  return () => {
    writeFileSync(resume, "")
    return done
  }
}

// A process that passes for the supervisor of `dir`, and heeds no signal.
function pretendSupervisor(dir, mode) {
  mkdirSync(join(dir, mode), { recursive: true })
  const script = join(dir, mode, "supervisor.mjs")
  writeFileSync(
    script,
    `for (const name of ["SIGTERM", "SIGUSR2"]) process.on(name, () => {})
setTimeout(() => process.exit(), 150_000)`,
  )
  const child = spawn(process.execPath, [script, dir, mode], {
    detached: true,
    stdio: "ignore",
  })
  return child.pid
}
const pretendService = (dir) =>
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 150_000)"], {
    cwd: dir,
    detached: true,
    stdio: "ignore",
  }).pid
function holdLock(dir, pid) {
  mkdirSync(join(dir, ".worker", "dev.lock"), { recursive: true })
  const owner = join(dir, ".worker", "dev.lock", "owner")
  writeFileSync(owner, JSON.stringify({ pid }))
}

// Starts a command, and tells once it has paused to wait for another process.
function waitingWorker(dir, args, env) {
  const [hook, paused] = ["waits.mjs", "waits"].map((name) => join(dir, name))
  writeFileSync(
    hook,
    `import { writeFileSync } from "node:fs"
const { setTimeout } = globalThis
if (process.argv[1].endsWith("worker.mjs"))
  globalThis.setTimeout = (...args) => {
    writeFileSync(${JSON.stringify(paused)}, "")
    return setTimeout(...args)
  }
`,
  )
  const done = worker(dir, args, { ...env, NODE_OPTIONS: `--import=${hook}` })
  return { done, waits: () => waitFor(() => existsSync(paused)) }
}

describe("worker up with paid services", { concurrency: true }, () => {
  test("a paid service is real when its key is set", async () => {
    const dir = checkout()
    const stdout = await ok(worker(dir, ["up"], { ...MODES, ...KEY }))
    assert.match(
      stdout,
      /paid service images {2}real {3}\(FIXTURE_IMAGES_KEY is set\)/,
    )
    assert.ok(!stdout.includes("real-key"), "the key is never printed")
    const { mode, paidServices, services } = runtime(dir)
    assert.equal(mode, "development")
    assert.deepEqual(paidServices, {
      images: { key: "FIXTURE_IMAGES_KEY", state: "real" },
    })
    assert.deepEqual(Object.keys(services), ["api", "web"])
    assert.deepEqual(await images(dir), {
      url: "https://images.example",
      key: "real-key",
    })
  })

  test("a paid service is fake when its key is missing or blank", async () => {
    const dir = checkout()
    const stdout = await ok(
      worker(dir, ["up"], { ...MODES, FIXTURE_IMAGES_KEY: " " }),
    )
    assert.match(
      stdout,
      /paid service images {2}fake {3}\(FIXTURE_IMAGES_KEY is not set\)/,
    )
    assert.deepEqual(await images(dir), {
      url: `${runtime(dir).services.api.url}/fake-images`,
      key: "",
    })
  })

  test("--fakes hides a key that is set and starts the services only for fakes", async () => {
    const dir = checkout()
    const stdout = await ok(
      worker(dir, ["up", "--fakes"], { ...MODES, ...KEY }),
    )
    assert.match(stdout, /is running with fakes/)
    assert.match(stdout, /paid service images {2}fake {3}\(--fakes\)/)
    const { mode, services } = runtime(dir)
    assert.equal(mode, "fakes")
    assert.deepEqual(Object.keys(services), ["api", "web", "built"])
    assert.deepEqual(await images(dir), {
      url: `${services.api.url}/fake-images`,
      key: "",
    })
    assert.match(
      await ok(worker(dir, ["up", "--fakes"], { ...MODES, ...KEY })),
      /Already running/,
    )
    assert.equal(readSets(dir).fakes.ready, false, "nothing was switched")
  })

  test("each mode keeps its id and origins, and is set up once", async () => {
    const dir = checkout()
    await ok(worker(dir, ["up"], MODES))
    const development = runtime(dir)
    await ok(worker(dir, ["up", "--fakes"], MODES))
    const fakes = runtime(dir)
    assert.notEqual(fakes.id, development.id)
    await ok(worker(dir, ["up"], MODES))
    assert.equal(runtime(dir).id, development.id)
    assertSameOrigin(dir, development)
    await ok(worker(dir, ["up", "--fakes"], MODES))
    assertSameOrigin(dir, fakes)
    const ids = readFileSync(join(dir, "setup.txt"), "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" ")[0])
    assert.deepEqual(ids, [development.id, fakes.id])
  })

  test("a saved port that is free is kept", async () => {
    const dir = checkout()
    await ok(worker(dir, ["up"], MODES))
    await ok(worker(dir, ["down", "--keep"], MODES))
    // Ports the system gives nobody else, so they are free for certain.
    const { development } = readSets(dir)
    for (const name of Object.keys(development.ports))
      development.ports[name] = await freePort()
    writeSets(dir, { development })
    for (const start of ["first", "second"]) {
      await ok(worker(dir, ["up"], MODES))
      for (const [name, { port }] of Object.entries(runtime(dir).services))
        assert.equal(port, development.ports[name], `${name}, ${start} start`)
      await ok(worker(dir, ["down", "--keep"], MODES))
      assert.deepEqual(readSets(dir).development.ports, development.ports)
    }
  })

  test("a config without paid services has fakes of its own too", async () => {
    const dir = checkout()
    const env = { FIXTURE_NAME: NAME }
    const first = await ok(worker(dir, ["up"], env))
    assert.ok(!first.includes("paid service"))
    assert.equal(runtime(dir).paidServices, undefined)
    await ok(worker(dir, ["up", "--fakes"], env))
    assert.equal(runtime(dir).mode, "fakes")
  })

  test("status names the mode of an env an older version started", async () => {
    const dir = checkout()
    await ok(worker(dir, ["up"], MODES))
    const { mode: _, ...older } = await settledRuntime(dir)
    writeRuntime(dir, older)
    const status = JSON.parse(await ok(worker(dir, ["status", "--json"])))
    assert.equal(status.status, "running")
    assert.equal(status.mode, "development")
    assert.deepEqual(status.kept, {})
    assert.match(await ok(worker(dir, ["up"], MODES)), /Already running/)
  })

  const stateFiles = (dir) =>
    ["runtime.json", "sets.json"].map((name) => join(dir, ".worker", name))
  const assertClosed = (files) => {
    for (const file of files)
      assert.equal(statSync(file).mode & 0o777, 0o600, file)
  }
  async function leftOpen() {
    const dir = checkout()
    await ok(worker(dir, ["up"], MODES))
    await ok(worker(dir, ["down", "--keep"], MODES))
    const files = stateFiles(dir).flatMap((file) => [
      file,
      `${file}.tmp`,
      `${file}.999999999.tmp`,
    ])
    for (const file of files) {
      if (!existsSync(file)) writeFileSync(file, "{}")
      chmodSync(file, 0o644)
    }
    return { dir, files }
  }

  for (const args of [["status"], ["down"], ["down", "--keep"]])
    test(`${args.join(" ")} closes state files an older version left open`, async () => {
      const { dir, files } = await leftOpen()
      await worker(dir, args, MODES)
      assertClosed(files.filter(existsSync))
    })

  for (const args of [["up"], ["up", "--fakes"]])
    test(`${args.join(" ")} closes them even when the config fails to load`, async () => {
      const { dir, files } = await leftOpen()
      writeFileSync(join(dir, "worker.config.mjs"), 'throw new Error("broken")')
      assert.equal((await worker(dir, args, MODES)).code, 1)
      assertClosed(files)
    })

  test("the next supervisor clears what dead processes left half written", async () => {
    const { dir, files } = await leftOpen()
    await ok(worker(dir, ["up"], MODES))
    assert.deepEqual(
      files.filter(existsSync),
      stateFiles(dir).filter(existsSync),
    )
  })

  test("down --keep closes what an older supervisor writes as it stops", async () => {
    const dir = checkout()
    const script = join(dir, "older", "supervisor.mjs")
    mkdirSync(join(dir, "older"))
    mkdirSync(join(dir, ".worker", "dev.lock"), { recursive: true })
    writeFileSync(
      script,
      `import { chmodSync, rmSync, writeFileSync } from "node:fs"
const { pid } = process
const root = process.argv[2]
const write = (status) => {
  for (const [name, value] of [
    ["runtime.json", { pid, root, mode: "development", status }],
    ["sets.json", { root, sets: {} }],
  ]) {
    writeFileSync(\`\${root}/.worker/\${name}\`, JSON.stringify(value))
    chmodSync(\`\${root}/.worker/\${name}\`, 0o644)
  }
}
setTimeout(() => process.exit(1), 30_000)
process.on("SIGUSR2", () => {
  write("stopped")
  rmSync(\`\${root}/.worker/dev.lock\`, { recursive: true })
  process.exit()
})
write("running")
writeFileSync(\`\${root}/.worker/dev.lock/owner\`, JSON.stringify({ pid }))
`,
    )
    const older = spawn(process.execPath, [script, dir], { stdio: "inherit" })
    await waitFor(() => liveSupervisor(dir) === older.pid)
    await ok(worker(dir, ["down", "--keep"], MODES))
    assert.equal(runtime(dir).status, "stopped", "it wrote as it stopped")
    assertClosed(stateFiles(dir))
  })

  test("refuses unknown options and --fresh on the development data", async () => {
    const dir = checkout()
    for (const [args, message] of [
      [["--fake"], /Unknown option --fake/],
      [["--fresh"], /use it with --fakes/],
    ]) {
      const { code, stderr } = await worker(dir, ["up", ...args], MODES)
      assert.equal(code, 1)
      assert.match(stderr, message)
    }
  })
})

describe("--fakes never lets a key out", { concurrency: true }, () => {
  const CANARY = "sk-canary-0123456789"
  const fromEnvironment = () => ({ FIXTURE_IMAGES_KEY: CANARY })
  const fromFile = (dir) => {
    const file = join(dir, "keys.env")
    writeFileSync(file, `FIXTURE_IMAGES_KEY=${CANARY}\n`)
    return { FIXTURE_KEY_FILE: file }
  }
  const DUMP = { ...MODES, FIXTURE_DUMP_ENV: "1" }
  const logs = (dir) =>
    readdirSync(join(dir, ".worker"), { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name }) => [
        name,
        readFileSync(join(dir, ".worker", name), "utf8"),
      ])

  function assertNoCanary(dir, { stdout, stderr }) {
    for (const [name, text] of [
      ["stdout", stdout],
      ["stderr", stderr],
      ...logs(dir),
    ])
      assert.ok(!text.includes(CANARY), `${name} holds the key`)
  }

  for (const [origin, keyFrom] of [
    ["the environment", fromEnvironment],
    ["a file the config loads", fromFile],
  ]) {
    test(`a key from ${origin} reaches no step, service, alias or log`, async () => {
      const dir = checkout()
      const env = { ...DUMP, ...keyFrom(dir) }
      const result = await worker(dir, ["up", "--fakes"], env)
      await ok(result)
      const text = Object.fromEntries(logs(dir))
      for (const log of ["install.log", "setup.log", "api.log"])
        assert.match(
          text[log] ?? "",
          /IMAGES_INHERITED_ALIAS/,
          `${log} holds the environment this test reads`,
        )
      assertNoCanary(dir, result)
      if (process.platform === "linux")
        for (const pid of [runtime(dir).pid, ...servicePids(dir)])
          assert.ok(
            !readFileSync(`/proc/${pid}/environ`, "utf8").includes(CANARY),
          )

      await ok(worker(dir, ["up"], env))
      assert.equal((await images(dir)).key, CANARY, "development has the key")
    })

    for (const failure of [
      { FIXTURE_FAIL_INSTALL: "1" },
      { FIXTURE_FAIL_SETUP: "1" },
      { FIXTURE_FAIL: "start" },
    ])
      test(`nor the output of ${Object.keys(failure)[0]}, from ${origin}`, async () => {
        const dir = checkout()
        const result = await worker(dir, ["up", "--fakes"], {
          ...DUMP,
          ...keyFrom(dir),
          ...failure,
        })
        assert.equal(result.code, 1)
        assertNoCanary(dir, result)
      })
  }

  for (const [tool, env] of [
    ["git", { CI: "" }],
    ["docker", { CI: "true" }],
  ])
    test(`nor ${tool}, which starts the shared stack`, async () => {
      const dir = checkout()
      const bin = mkdtempSync(join(tmpdir(), "worker-env-bin-"))
      try {
        const seen = join(bin, "seen.txt")
        writeFileSync(join(bin, tool), `#!/bin/sh\nenv >> ${seen}\nexit 1\n`, {
          mode: 0o755,
        })
        const { code } = await worker(dir, ["up", "--fakes"], {
          ...MODES,
          ...fromEnvironment(),
          ...env,
          PATH: `${bin}:${process.env.PATH}`,
          XDG_CACHE_HOME: bin,
          FIXTURE_STACK_PROJECT: "never-started",
        })
        assert.equal(code, 1)
        const text = readFileSync(seen, "utf8")
        assert.match(text, /FIXTURE_IMAGES_KEY=\n/)
        assert.ok(!text.includes(CANARY))
      } finally {
        rmSync(bin, { recursive: true, force: true })
      }
    })

  test("a config that sets a key by itself is refused, without showing it", async () => {
    const dir = checkout()
    const result = await worker(dir, ["up", "--fakes"], {
      ...MODES,
      FIXTURE_KEY_OVERRIDE: CANARY,
    })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /FIXTURE_IMAGES_KEY got a value while/)
    assert.ok(!`${result.stdout}${result.stderr}`.includes(CANARY))
  })

  test("a config that throws the key is refused, without showing it", async () => {
    const dir = checkout()
    writeFileSync(
      join(dir, "worker.config.mjs"),
      "throw new Error(process.env.FIXTURE_IMAGES_KEY)",
    )
    const result = await worker(dir, ["up", "--fakes"], {
      ...MODES,
      ...fromEnvironment(),
    })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /could not be loaded to learn the keys/)
    assert.ok(!`${result.stdout}${result.stderr}`.includes(CANARY))
  })
})

describe("down --fakes", { concurrency: true }, () => {
  const DOWN = ["down", "--fakes"]
  async function bothKept() {
    const dir = checkout()
    await ok(worker(dir, ["up"], MODES))
    await ok(worker(dir, ["up", "--fakes"], MODES))
    return { dir, development: readSets(dir).development }
  }

  test("says so when there is nothing to remove, and leaves development alone", async () => {
    const dir = checkout()
    assert.match(await ok(worker(dir, DOWN, MODES)), /nothing to remove/)
    await ok(worker(dir, ["up"], MODES))
    const { pid } = runtime(dir)
    assert.match(await ok(worker(dir, DOWN, MODES)), /nothing to remove/)
    assert.equal(liveSupervisor(dir), pid)
    await ok(worker(dir, ["down", "--keep"], MODES))
    const sets = readSets(dir)
    assert.match(await ok(worker(dir, DOWN, MODES)), /nothing to remove/)
    assert.deepEqual(readSets(dir), sets)
  })

  test("stops running fakes and removes them, kept before or not", async () => {
    const { dir, development } = await bothKept()
    assert.match(
      await ok(worker(dir, DOWN, MODES)),
      /Removed the data of fakes/,
    )
    assert.equal(liveSupervisor(dir), undefined)
    assert.deepEqual(readSets(dir), { development })
    await ok(worker(dir, ["up", "--fakes"], MODES))
    await ok(worker(dir, ["down", "--keep"], MODES))
    await ok(worker(dir, ["up", "--fakes"], MODES))
    assert.ok(readSets(dir).fakes.ready)
    await ok(worker(dir, DOWN, MODES))
    assert.equal(liveSupervisor(dir), undefined)
    assert.deepEqual(readSets(dir), { development })
  })

  test("removes kept fakes while development runs on, for good", async () => {
    const { dir, development } = await bothKept()
    await ok(worker(dir, ["up"], MODES))
    const { pid, id } = runtime(dir)
    await ok(worker(dir, DOWN, MODES))
    assert.equal(liveSupervisor(dir), pid)
    assert.equal((await images(dir)).key, "")
    assert.deepEqual(readSets(dir), { development })
    await ok(worker(dir, ["down", "--keep"], MODES))
    assert.deepEqual(readSets(dir), { development })
    await ok(worker(dir, ["up"], MODES))
    assert.equal(runtime(dir).id, id)
  })

  test("development started just before the removal runs on", async () => {
    const dir = checkout()
    await ok(worker(dir, ["up", "--fakes"], MODES))
    await ok(worker(dir, ["down", "--keep"], MODES))
    const resume = await pausedRemoval(dir, MODES)
    await ok(worker(dir, ["up"], MODES))
    const { pid, id } = runtime(dir)
    await ok(resume())
    assert.equal(liveSupervisor(dir), pid)
    assert.equal((await images(dir)).key, "")
    const { development, ...others } = readSets(dir)
    assert.equal(development.id, id)
    assert.deepEqual(others, {})
  })

  test("waits for a switch to development, which then runs on", async () => {
    const { dir, development } = await bothKept()
    const fakes = runtime(dir).pid
    // Stopped, the supervisor can take neither request yet.
    process.kill(fakes, "SIGSTOP")
    const up = worker(dir, ["up"], MODES)
    await waitFor(() => handOverRequest(dir) === fakes)
    const down = worker(dir, DOWN, MODES)
    await sleep(500)
    process.kill(fakes, "SIGCONT")
    await ok(up)
    await ok(down)
    assert.equal(runtime(dir).status, "running")
    assert.equal(runtime(dir).id, development.id)
    assert.deepEqual(readSets(dir), { development })
  })

  test("changes nothing when an older supervisor runs development", async () => {
    const { dir } = await bothKept()
    await ok(worker(dir, ["up"], MODES))
    const sets = readSets(dir)
    const { removesFakes: _, ...older } = await settledRuntime(dir)
    writeRuntime(dir, older)
    const { code, stderr } = await worker(dir, DOWN, MODES)
    assert.equal(code, 1)
    assert.match(stderr, /Nothing was changed/)
    assert.equal(liveSupervisor(dir), older.pid)
    assert.deepEqual(readSets(dir), sets)
    await ok(worker(dir, ["down", "--keep"], MODES))
    await ok(worker(dir, DOWN, MODES))
    assert.deepEqual(readSets(dir), { development: sets.development })
  })

  test("stops the services killed fakes left, never those of development", async () => {
    for (const [mode, args] of [
      ["fakes", ["up", "--fakes"]],
      ["development", ["up"]],
    ]) {
      const { dir } = await bothKept()
      await ok(worker(dir, args, MODES))
      const { pid } = runtime(dir)
      const orphans = servicePids(dir)
      process.kill(pid, "SIGKILL")
      await waitFor(() => !isAlive(pid))
      await ok(worker(dir, DOWN, MODES))
      assert.ok(orphans.every((pid) => isAlive(pid) === (mode !== "fakes")))
      assert.deepEqual(Object.keys(readSets(dir)), ["development"])
    }
  })

  test("removes kept fakes while development is still in its setup", async () => {
    const dir = checkout()
    await ok(worker(dir, ["up", "--fakes"], MODES))
    await ok(worker(dir, ["down", "--keep"], MODES))
    writeFileSync(join(dir, "setup.mjs"), "setInterval(() => {}, 1000)")
    const up = worker(dir, ["up"], MODES)
    await waitFor(() => readSets(dir).development)
    const pid = liveSupervisor(dir)
    await ok(worker(dir, DOWN, MODES))
    assert.equal(liveSupervisor(dir), pid)
    assert.equal(runtime(dir).status, "starting")
    assert.deepEqual(Object.keys(readSets(dir)), ["development"])
    await ok(worker(dir, ["down"], MODES))
    await up
  })

  test("running fakes ignore a request to remove the fakes", async () => {
    const { dir } = await bothKept()
    const { pid } = runtime(dir)
    const sets = readSets(dir)
    requestFakesRemoval(dir, pid)
    process.kill(pid, "SIGUSR2")
    await waitFor(() => fakesRemovalRequest(dir) === undefined)
    assert.equal(liveSupervisor(dir), pid)
    assert.deepEqual(readSets(dir), sets)
  })

  test("killing stuck fakes spares the services of an env that started meanwhile", async () => {
    const dir = checkout()
    const removal = pretendSupervisor(dir, "remove")
    const stuck = pretendSupervisor(dir, "fakes")
    const next = pretendSupervisor(dir, "development")
    const [old, started] = [pretendService(dir), pretendService(dir)]
    const record = (pid, mode, service) =>
      writeRuntime(dir, {
        pid,
        root: dir,
        mode,
        status: "running",
        services: { api: { pid: service } },
      })
    try {
      holdLock(dir, removal)
      await waitFor(() => liveSupervisor(dir) === removal)
      const down = worker(dir, DOWN, MODES)
      // They are killed 30 s later, past the limit of the command: gone is gone.
      await sleep(40_000)
      record(stuck, "fakes", old)
      holdLock(dir, stuck)
      await sleep(3000)
      record(next, "development", started)
      await ok(down)
      assert.deepEqual([stuck, old].filter(isAlive), [])
      assert.deepEqual([next, started].filter(isAlive), [next, started])
    } finally {
      for (const pid of [removal, stuck, next, old, started].filter(isAlive))
        process.kill(pid, "SIGKILL")
    }
  })

  test("is refused with --keep", async () => {
    const { dir } = await bothKept()
    const { pid } = runtime(dir)
    const { code, stderr } = await worker(dir, [...DOWN, "--keep"], MODES)
    assert.equal(code, 1)
    assert.match(stderr, /without --keep/)
    assert.equal(liveSupervisor(dir), pid)
  })
})

describe("a removal in progress", { concurrency: true }, () => {
  async function bothKept() {
    const { mongo, env } = stubbedMongo()
    const dir = checkout()
    await ok(worker(dir, ["up"], env))
    await ok(worker(dir, ["up", "--fakes"], env))
    await ok(worker(dir, ["down", "--keep"], env))
    return { mongo, env, dir, sets: readSets(dir) }
  }

  for (const first of [["down"], ["down", "--fakes"]])
    test(`${first.join(" ")} first, down and down --fakes wait for each other`, async () => {
      const { mongo, env, dir, sets } = await bothKept()
      mongo.hold("dropDatabase")
      const second = first.length > 1 ? ["down"] : ["down", "--fakes"]
      const one = worker(dir, first, env)
      await waitFor(() => mongo.calls("dropDatabase").length)
      const two = waitingWorker(dir, second, env)
      await two.waits()
      mongo.release()
      const outputs = await Promise.all([ok(one), ok(two.done)])
      assert.ok(!outputs.join("").includes("undefined"))
      assert.deepEqual(
        mongo
          .calls("dropDatabase")
          .map(({ database }) => database)
          .sort(),
        [sets.development.id, sets.fakes.id].sort(),
        "each is dropped once",
      )
      assert.deepEqual(readSets(dir), {})
      assert.deepEqual(mongo.databases(), [])
    })

  test("down --keep and up wait for the removal of the fakes", async () => {
    const { mongo, env, dir, sets } = await bothKept()
    mongo.hold("dropDatabase")
    const removal = worker(dir, ["down", "--fakes"], env)
    await waitFor(() => mongo.calls("dropDatabase").length)
    const keep = waitingWorker(dir, ["down", "--keep"], env)
    await keep.waits()
    mongo.release()
    await ok(keep.done)
    assert.deepEqual(Object.keys(readSets(dir)), ["development"])
    await ok(removal)
    await ok(worker(dir, ["up"], env))
    assert.equal(runtime(dir).id, sets.development.id)
    assert.equal(mongo.calls("dropDatabase").length, 1)
  })

  test("it goes on when Ctrl-C ends the command that started it", async () => {
    const { mongo, env, dir } = await bothKept()
    mongo.hold("dropDatabase")
    const options = { detached: true }
    const { child, done } = startWorker(dir, ["down", "--fakes"], env, options)
    await waitFor(() => mongo.calls("dropDatabase").length)
    process.kill(-child.pid, "SIGINT")
    await done
    mongo.release()
    await waitFor(() => !readSets(dir).fakes)
    assert.equal(mongo.calls("dropDatabase").length, 1)
  })

  test("a stopping supervisor is not killed when its record is deleted", async () => {
    const dir = checkout()
    const pid = pretendSupervisor(dir, "development")
    const record = (status) =>
      writeRuntime(dir, { pid, root: dir, mode: "development", status })
    try {
      holdLock(dir, pid)
      await waitFor(() => liveSupervisor(dir) === pid)
      record("running")
      const down = waitingWorker(dir, ["down"], MODES)
      await down.waits()
      record("stopping")
      // Time for the command to read it.
      await sleep(3000)
      rmSync(join(dir, ".worker", "runtime.json"))
      // One that does not react is killed after 30 s.
      await sleep(33_000)
      assert.ok(isAlive(pid))
      process.kill(pid, "SIGKILL")
      await ok(down.done)
    } finally {
      if (isAlive(pid)) process.kill(pid, "SIGKILL")
    }
  })

  for (const [what, mode, status] of [
    ["a process that removes data", "remove"],
    ["fakes that are stopping", "fakes", "stopping"],
  ])
    for (const args of [["down"], ["down", "--fakes"]])
      test(`${args.join(" ")} gives up on ${what} without killing it`, async () => {
        const dir = checkout()
        const pid = pretendSupervisor(dir, mode)
        try {
          holdLock(dir, pid)
          await waitFor(() => liveSupervisor(dir) === pid)
          if (status) writeRuntime(dir, { pid, root: dir, mode, status })
          const { code, stderr } = await worker(dir, args, MODES)
          assert.equal(code, 1)
          assert.match(stderr, /^Gave up after 60 s of waiting for .*\d+/)
          assert.ok(isAlive(pid))
        } finally {
          process.kill(pid, "SIGKILL")
        }
      })

  for (const args of [["down"], ["down", "--fakes"]])
    test(`${args.join(" ")} waits for a database still being created`, async () => {
      const { mongo, env } = stubbedMongo()
      const dir = checkout()
      mongo.hold("replaceOne")
      const up = worker(dir, ["up", "--fakes"], env)
      await waitFor(() => mongo.calls("replaceOne").length)
      const down = worker(dir, args, env)
      await waitFor(() => runtime(dir).status !== "starting")
      // Time to drop too early.
      await Promise.race([down, sleep(2000)])
      assert.equal(mongo.calls("dropDatabase").length, 0)
      mongo.release()
      await ok(down)
      await up
      assert.deepEqual(readSets(dir), {})
      assert.deepEqual(mongo.databases(), [])
      assert.equal(mongo.calls("replaceOne").length, 1)
    })

  test("no setup step starts once the env is stopping", async () => {
    const dir = checkout()
    writeFileSync(
      join(dir, "setup.mjs"),
      `import { appendFileSync } from "node:fs"
process.on("SIGTERM", () => process.exit())
setTimeout(() => process.exit(), 60_000)
appendFileSync("steps.txt", process.pid + "\\n")`,
    )
    const config = join(dir, "worker.config.mjs")
    writeFileSync(
      config,
      `${readFileSync(config, "utf8").replace("export default", "const config =")}
export default { ...config, setup: [...config.setup, ...config.setup] }`,
    )
    const steps = () =>
      readFileSync(join(dir, "steps.txt"), "utf8").trim().split("\n")
    const up = worker(dir, ["up", "--fakes"], MODES)
    await waitFor(() => existsSync(join(dir, "steps.txt")) && steps()[0])
    await ok(worker(dir, ["down", "--fakes"], MODES))
    await up
    // Time for a second one to start.
    await sleep(2500)
    assert.equal(steps().length, 1)
    assert.ok(!isAlive(Number(steps()[0])))
  })

  test("development answers during the whole removal of Mongo fakes", async () => {
    const { mongo, env, dir } = await bothKept()
    await ok(worker(dir, ["up"], env))
    const { url } = runtime(dir).services.api
    mongo.hold("dropDatabase")
    const removal = worker(dir, ["down", "--fakes"], env)
    await waitFor(() => mongo.calls("dropDatabase").length)
    for (let answers = 0; answers < 20; answers++) {
      const signal = AbortSignal.timeout(10_000)
      assert.ok((await fetch(`${url}/health`, { signal })).ok)
      await sleep(50)
    }
    assert.ok(readSets(dir).fakes, "the removal still runs")
    mongo.release()
    await ok(removal)
    assert.deepEqual(Object.keys(readSets(dir)), ["development"])
  })
})

describe("an env whose record is gone", { concurrency: true }, () => {
  // Nothing writes the record again while a connection stays open.
  async function unrecorded(t, mode) {
    const { mongo, env } = stubbedMongo()
    const dir = checkout()
    const [first, last] = [["up"], ["up", "--fakes"]]
    for (const args of mode === "fakes" ? [first, last] : [last, first])
      await ok(worker(dir, args, env))
    const { pid, services } = await settledRuntime(dir)
    const browser = connect(services.web.port, "127.0.0.1")
    browser.on("error", () => {})
    t.after(() => browser.destroy())
    await waitFor(() => runtime(dir).idleSince === null)
    rmSync(join(dir, ".worker", "runtime.json"))
    return { mongo, env, dir, pid, sets: readSets(dir) }
  }

  for (const mode of ["development", "fakes"]) {
    test(`down stops ${mode} and removes all data`, async (t) => {
      const { mongo, env, dir, pid } = await unrecorded(t, mode)
      await ok(worker(dir, ["down"], env))
      assert.ok(!isAlive(pid))
      assert.deepEqual(readSets(dir), {})
      assert.deepEqual(mongo.databases(), [])
    })

    test(`down --keep stops ${mode} and keeps all data`, async (t) => {
      const { mongo, env, dir, pid, sets } = await unrecorded(t, mode)
      await ok(worker(dir, ["down", "--keep"], env))
      assert.ok(!isAlive(pid))
      assert.deepEqual(
        Object.values(readSets(dir)).map(({ id, ready }) => [id, ready]),
        Object.values(sets).map(({ id }) => [id, true]),
      )
      assert.equal(mongo.databases().length, 2)
    })
  }

  test("down --fakes stops the fakes and removes them only", async (t) => {
    const { mongo, env, dir, pid, sets } = await unrecorded(t, "fakes")
    await ok(worker(dir, ["down", "--fakes"], env))
    assert.ok(!isAlive(pid))
    assert.deepEqual(readSets(dir), { development: sets.development })
    assert.deepEqual(mongo.databases(), [sets.development.id])
  })

  test("down --fakes and up leave development alone, and say how to stop it", async (t) => {
    const { env, dir, pid, sets } = await unrecorded(t, "development")
    for (const args of [["down", "--fakes"], ["up"], ["up", "--fakes"]]) {
      const { code, stderr } = await worker(dir, args, env)
      assert.equal(code, 1)
      assert.match(
        stderr,
        /^The record .* of the development env .* is gone.*`worker down --keep`/,
      )
      assert.ok(isAlive(pid))
      assert.deepEqual(readSets(dir), sets)
    }
  })
})

describe("switching requests", { concurrency: true }, () => {
  test("up waits for a switch whose command was killed, then starts its mode", async () => {
    const dir = checkout()
    await ok(worker(dir, ["up"], MODES))
    const { id, pid } = runtime(dir)
    // Stopped, the supervisor cannot take the request yet.
    process.kill(pid, "SIGSTOP")
    const interrupted = startWorker(dir, ["up", "--fakes"], MODES)
    await waitFor(() => handOverRequest(dir) === pid)
    interrupted.child.kill("SIGKILL")
    await interrupted.done
    const next = startWorker(dir, ["up"], MODES)
    let settled = false
    void next.done.then(() => (settled = true))
    await sleep(1500)
    assert.equal(settled, false, "it does not trust an env about to stop")
    process.kill(pid, "SIGCONT")
    await ok(next.done)
    assert.ok(!isAlive(pid))
    assert.equal(runtime(dir).id, id)
    assert.notEqual(runtime(dir).pid, pid)
    assert.equal((await worker(dir, ["status"], MODES)).code, 0)
  })

  test("up completes a switch whose command died before it asked", async () => {
    const dir = checkout()
    await ok(worker(dir, ["up"], MODES))
    const { id, pid } = runtime(dir)
    requestHandOver(dir, pid)
    await ok(worker(dir, ["up"], MODES))
    assert.equal(runtime(dir).id, id)
    assert.ok(!isAlive(pid))
    assert.equal(handOverRequest(dir), undefined)
  })

  test("commands that ask at the same time do not fail", async () => {
    const dir = checkout()
    mkdirSync(join(dir, ".worker"))
    const state = new URL("../src/state.mjs", import.meta.url).href
    const ask = `
      import { requestFakesRemoval, requestHandOver } from ${JSON.stringify(state)}
      for (let i = 0; i < 1000; i++)
        for (const request of [requestFakesRemoval, requestHandOver])
          request(process.argv[1], 1)`
    const codes = await Promise.all(
      Array.from({ length: 4 }, () => {
        const args = ["--input-type=module", "-e", ask, dir]
        const child = spawn(process.execPath, args, { stdio: "ignore" })
        return new Promise((done) => child.once("exit", done))
      }),
    )
    assert.deepEqual(codes, [0, 0, 0, 0])
  })

  test("an env that cannot record its data keeps running", async () => {
    const dir = checkout()
    await ok(worker(dir, ["up"], MODES))
    const { pid } = runtime(dir)
    const blocker = join(dir, ".worker", `sets.json.${pid}.tmp`)
    mkdirSync(blocker)
    for (const args of [
      ["up", "--fakes"],
      ["down", "--keep"],
    ]) {
      const { code, stderr } = await worker(dir, args, MODES)
      assert.equal(code, 1)
      assert.match(stderr, /still runs as before/)
      assert.ok(isAlive(pid))
    }
    assert.match(await ok(worker(dir, ["up"], MODES)), /Already running/)
    rmSync(blocker, { recursive: true })
    await ok(worker(dir, ["up", "--fakes"], MODES))
  })
})

describe(
  "data of the two modes",
  {
    concurrency: 4,
    skip:
      !(POSTGRES && REDIS) &&
      "set WORKER_ENV_TEST_POSTGRES_URL and WORKER_ENV_TEST_REDIS_URL",
  },
  () => {
    const DATA = {
      ...MODES,
      FIXTURE_POSTGRES_URL: POSTGRES,
      FIXTURE_REDIS_URL: REDIS,
    }

    async function sql(id, text) {
      const url = new URL(POSTGRES)
      url.pathname = `/${id}`
      const client = new pg.Client({ connectionString: url.href })
      await client.connect()
      try {
        return (await client.query(text)).rows
      } finally {
        await client.end()
      }
    }
    async function write(id, note) {
      await sql(id, "CREATE TABLE IF NOT EXISTS notes (note text)")
      await sql(id, `INSERT INTO notes VALUES ('${note}')`)
      await redisCommand(REDIS, "SET", `${id}:note`, note)
    }
    async function read(id) {
      const rows = await sql(id, "SELECT note FROM notes")
      return {
        rows: rows.map(({ note }) => note),
        key: await redisCommand(REDIS, "GET", `${id}:note`),
      }
    }
    const WRITTEN = { rows: ["written"], key: "written" }
    const exists = async (id) =>
      (
        await provider({ type: "postgres", url: POSTGRES }).list(
          id.split("_worker_")[0],
        )
      ).some((record) => record.id === id) ||
      (await scanKeys(REDIS, `${id}*`)).length > 0

    async function developed(env = DATA) {
      const dir = checkout()
      await ok(worker(dir, ["up"], env))
      const { id } = runtime(dir)
      await write(id, "written")
      return { dir, id }
    }
    const status = async (dir) => {
      const { stdout } = await worker(dir, ["status", "--json"], DATA)
      const { status, mode, kept } = JSON.parse(stdout)
      return { status, mode, kept }
    }
    // Another checkout's `worker up` collects what dead supervisors left.
    const collectFromAnotherCheckout = async () => {
      const dir = checkout()
      await ok(worker(dir, ["up"], DATA))
      await ok(worker(dir, ["down"], DATA))
    }
    async function assertResumed(dir, id) {
      await collectFromAnotherCheckout()
      await ok(worker(dir, ["up"], DATA))
      assert.equal(runtime(dir).id, id)
      assert.equal(runtime(dir).mode, "development")
      assert.deepEqual(await read(id), WRITTEN)
    }

    test("development data survives a switch to fakes and back; down removes both", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const fakes = runtime(dir).id
      await write(fakes, "fake")
      await assertResumed(dir, id)
      await ok(worker(dir, ["up", "--fakes"], DATA))
      assert.deepEqual(await read(fakes), { rows: ["fake"], key: "fake" })
      const stdout = await ok(worker(dir, ["down"], DATA))
      assert.match(stdout, /Removed the data of development and fakes/)
      assert.equal(await exists(id), false)
      assert.equal(await exists(fakes), false)
      assert.deepEqual(readSets(dir), {})
    })

    test("--fresh empties the fakes only", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const first = runtime(dir).id
      await write(first, "fake")
      await ok(worker(dir, ["up", "--fakes", "--fresh"], DATA))
      const second = runtime(dir).id
      assert.notEqual(second, first)
      assert.equal(await exists(first), false)
      await ok(worker(dir, ["up"], DATA))
      await ok(worker(dir, ["up", "--fakes", "--fresh"], DATA))
      assert.equal(await exists(second), false)
      await assertResumed(dir, id)
    })

    for (const [what, failure] of [
      ["a failed install", { FIXTURE_FAIL_INSTALL: "1" }],
      ["a failed setup", { FIXTURE_FAIL_SETUP: "1" }],
      ["a service that does not start", { FIXTURE_FAIL: "start" }],
    ])
      test(`development data survives ${what} of the fakes`, async () => {
        const { dir, id } = await developed()
        const { code, stderr } = await worker(dir, ["up", "--fakes"], {
          ...DATA,
          ...failure,
        })
        assert.equal(code, 1)
        assert.match(stderr, /The development data .* is kept/)
        const broken = runtime(dir).id
        if (broken !== id) assert.equal(await exists(broken), false)
        assert.deepEqual(Object.keys(readSets(dir)), ["development"])
        assert.deepEqual(await status(dir), {
          status: "stopped",
          mode: undefined,
          kept: { development: id },
        })
        await assertResumed(dir, id)
      })

    test("development data survives a failed switch back", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const { code } = await worker(dir, ["up"], {
        ...DATA,
        FIXTURE_FAIL: "start",
      })
      assert.equal(code, 1)
      await assertResumed(dir, id)
    })

    test("development data survives a service crash while fakes run", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const { pid } = runtime(dir)
      process.kill(servicePids(dir)[0], "SIGKILL")
      await waitFor(() => !isAlive(pid))
      await assertResumed(dir, id)
    })

    // From the first moment of the hand-over to the start of the fakes.
    for (const delayMs of [0, 15, 60, 200, 450])
      test(`development data survives SIGKILL of everything ${delayMs} ms after the data is held`, async () => {
        const { dir, id } = await developed()
        const old = runtime(dir).pid
        const { child, done } = startWorker(dir, ["up", "--fakes"], DATA)
        await waitFor(() => readSets(dir).development?.ready)
        await sleep(delayMs)
        child.kill("SIGKILL")
        for (const pid of [old, liveSupervisor(dir)])
          try {
            if (pid) process.kill(pid, "SIGKILL")
          } catch (error) {
            assert.equal(error.code, "ESRCH")
          }
        await done
        await assertResumed(dir, id)
      })

    test("development data survives when only the command is killed", async () => {
      const { dir, id } = await developed()
      const { child, done } = startWorker(dir, ["up", "--fakes"], DATA)
      await waitFor(() => readSets(dir).development?.ready)
      child.kill("SIGKILL")
      await done
      await assertResumed(dir, id)
    })

    test("development data survives SIGTERM of the supervisor while fakes run", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const { pid } = runtime(dir)
      process.kill(pid, "SIGTERM")
      await waitFor(() => !isAlive(pid))
      await assertResumed(dir, id)
    })

    test("development data survives opposite commands at the same time", async () => {
      const { dir, id } = await developed()
      await Promise.all([
        worker(dir, ["up", "--fakes"], DATA),
        worker(dir, ["up"], DATA),
        worker(dir, ["up", "--fakes", "--fresh"], DATA),
      ])
      await assertResumed(dir, id)
    })

    test("development started just before down --fakes removes keeps its data", async () => {
      const dir = checkout()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const fakes = runtime(dir).id
      await ok(worker(dir, ["down", "--keep"], DATA))
      const resume = await pausedRemoval(dir, DATA)
      await ok(worker(dir, ["up"], DATA))
      const { pid, id } = runtime(dir)
      await write(id, "written")
      await ok(resume())
      assert.equal(liveSupervisor(dir), pid)
      assert.deepEqual(await read(id), WRITTEN)
      assert.equal(await exists(fakes), false)
    })

    test("development data survives down --fakes amid other commands", async () => {
      const { dir, id } = await developed()
      await Promise.all([
        worker(dir, ["up", "--fakes"], DATA),
        worker(dir, ["down", "--fakes"], DATA),
        worker(dir, ["up"], DATA),
        worker(dir, ["down", "--fakes"], DATA),
      ])
      await ok(worker(dir, ["down", "--fakes"], DATA))
      assert.deepEqual(Object.keys(readSets(dir)), ["development"])
      await assertResumed(dir, id)
    })

    test("down --fakes fails while Postgres does not answer, then removes them", async () => {
      const { env: shared, proxy, reopen } = await closablePostgres()
      const env = { ...shared, FIXTURE_NAME: "modes-fakes-outage" }
      const { dir, id } = await developed(env)
      await ok(worker(dir, ["up", "--fakes"], env))
      const fakes = runtime(dir).id
      await ok(worker(dir, ["up"], env))
      const { pid } = runtime(dir)
      proxy.close()
      const { code, stderr } = await worker(dir, ["down", "--fakes"], env)
      assert.equal(code, 1)
      assert.match(stderr, /stays on record/)
      const reopened = await reopen()
      await ok(worker(dir, ["down", "--fakes"], env))
      assert.equal(liveSupervisor(dir), pid)
      assert.deepEqual(await read(id), WRITTEN)
      assert.equal(await exists(fakes), false)
      await ok(worker(dir, ["down"], env))
      reopened.close()
    })

    for (const args of [["down"], ["down", "--keep"]])
      for (const outcome of ["ends", "fails"])
        test(`${args.join(" ")} waits for a removal of the fakes that ${outcome}`, async () => {
          const slow = await slowPostgres()
          const env = {
            ...DATA,
            FIXTURE_NAME: "modes-slow",
            FIXTURE_POSTGRES_URL: slow.url,
          }
          const { dir, id } = await developed(env)
          await ok(worker(dir, ["up", "--fakes"], env))
          const fakes = runtime(dir).id
          await ok(worker(dir, ["up"], env))
          const { pid } = runtime(dir)
          slow.hold()
          const removal = worker(dir, ["down", "--fakes"], env)
          await waitFor(() => readSets(dir).fakes?.ready === false)
          const down = worker(dir, args, env)
          await waitFor(() => runtime(dir).status === "stopping")
          await sleep(500)
          assert.ok(isAlive(pid), "the removal is not cut short")
          if (outcome === "fails") slow.refuse()
          else slow.resume()
          await waitFor(() => !isAlive(pid))
          const results = await Promise.all([removal, down])
          if (outcome === "fails") {
            assert.equal(results[0].code, 1)
            assert.equal(readSets(dir).fakes.id, fakes)
            slow.resume()
            await ok(worker(dir, args, env))
            await ok(worker(dir, ["down", "--fakes"], env))
          } else for (const result of results) await ok(result)
          assert.equal(await exists(fakes), false)
          const kept = args.includes("--keep")
          assert.equal(await exists(id), kept)
          assert.deepEqual(
            Object.keys(readSets(dir)),
            kept ? ["development"] : [],
          )
          if (kept) assert.deepEqual(await read(id), WRITTEN)
          await ok(worker(dir, ["down"], env))
          slow.close()
        })

    for (const args of [["down"], ["down", "--fakes"]])
      test(`${args.join(" ")} waits for a Postgres database still being created`, async (t) => {
        const { url, creating, release, close } = await slowCreation()
        t.after(close)
        const env = { ...DATA, FIXTURE_POSTGRES_URL: url }
        const dir = checkout()
        const up = worker(dir, ["up", "--fakes"], env)
        await waitFor(() => creating.length)
        const { id } = readSets(dir).fakes
        const down = worker(dir, args, env)
        await waitFor(() => runtime(dir).status !== "starting")
        // Time to drop too early.
        await Promise.race([down, sleep(2000)])
        await release()
        await ok(down)
        await up
        assert.equal(creating.length, 1)
        assert.deepEqual(readSets(dir), {})
        assert.equal(await exists(id), false)
      })

    // Postgres behind a relay that creates databases only once released, whether or
    // not their client still waits. The release ends once they are created.
    async function slowCreation() {
      const { port } = new URL(POSTGRES)
      const creating = []
      let open
      const released = new Promise((done) => (open = done))
      const server = createServer({ allowHalfOpen: true }, (client) => {
        const upstream = connect(Number(port), "127.0.0.1")
        for (const socket of [client, upstream]) socket.on("error", () => {})
        upstream.pipe(client)
        let sent = Promise.resolve()
        client.on("data", (chunk) => {
          if (chunk.includes("CREATE DATABASE")) {
            creating.push(once(upstream, "close"))
            sent = released
          }
          void sent.then(() => upstream.write(chunk))
        })
        client.on("close", () => void sent.then(() => upstream.end()))
        client.on("end", () => void sent.then(() => upstream.end()))
      })
      await once(server.listen(0, "127.0.0.1"), "listening")
      const url = new URL(POSTGRES)
      url.port = server.address().port
      const release = () => {
        open()
        return Promise.all(creating)
      }
      const close = () => {
        open()
        server.close()
      }
      return { url: url.href, creating, release, close }
    }

    // Postgres behind a relay that can leave new clients without an answer, or
    // turn them away.
    async function slowPostgres() {
      const { port } = new URL(POSTGRES)
      let state = "open"
      let waiting = []
      const relay = (client) => {
        const upstream = connect(Number(port), "127.0.0.1")
        client.pipe(upstream).pipe(client)
        client.on("error", () => upstream.destroy())
        upstream.on("error", () => client.destroy())
      }
      const settle = (next, each) => {
        state = next
        for (const client of waiting.splice(0)) each(client)
      }
      const server = createServer((client) => {
        client.on("error", () => {})
        if (state === "open") relay(client)
        else if (state === "refusing") client.destroy()
        else waiting.push(client)
      })
      await once(server.listen(0, "127.0.0.1"), "listening")
      const url = new URL(POSTGRES)
      url.port = server.address().port
      return {
        url: url.href,
        hold: () => (state = "holding"),
        refuse: () => settle("refusing", (client) => client.destroy()),
        resume: () => settle("open", relay),
        close: () => server.close(),
      }
    }

    // Postgres behind a port the test can close, then open again.
    async function closablePostgres() {
      const { hostname, port } = new URL(POSTGRES)
      assert.match(hostname, /^(localhost|127\.0\.0\.1)$/)
      const proxy = await passThrough(Number(port), () => {}, await freePort())
      const url = new URL(POSTGRES)
      url.port = proxy.port
      return {
        env: { ...DATA, FIXTURE_POSTGRES_URL: url.href },
        proxy,
        reopen: () => passThrough(Number(port), () => {}, proxy.port),
      }
    }

    test("down before any switch fails while Postgres does not answer, then removes the data", async () => {
      const { env: shared, proxy, reopen } = await closablePostgres()
      const env = { ...shared, FIXTURE_NAME: "modes-outage" }
      const { dir, id } = await developed(env)
      proxy.close()
      const failed = await worker(dir, ["down"], env)
      assert.equal(failed.code, 1)
      assert.match(failed.stderr, /stays on record/)
      const { stdout } = await worker(dir, ["status", "--json"], env)
      assert.deepEqual(JSON.parse(stdout).leftover, { development: id })
      assert.ok(await exists(id))
      const back = await reopen()
      await ok(worker(dir, ["down"], env))
      back.close()
      assert.equal(await exists(id), false)
      assert.deepEqual(readSets(dir), {})
    })

    for (const args of [["up"], ["up", "--fakes"]])
      test(`down removes what a first ${args.join(" ")} left when its supervisor was killed`, async () => {
        const dir = checkout()
        const env = { ...DATA, FIXTURE_NAME: `modes-killed${args.length}` }
        await ok(worker(dir, args, env))
        const { id, pid } = runtime(dir)
        const orphans = servicePids(dir)
        process.kill(pid, "SIGKILL")
        await waitFor(() => !isAlive(pid))
        assert.ok(orphans.every(isAlive))
        await ok(worker(dir, ["down"], env))
        assert.ok(orphans.every((orphan) => !isAlive(orphan)))
        assert.equal(await exists(id), false)
      })

    test("kept data is not resumed on another address, and stays removable", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["down", "--keep"], DATA))
      const saved = readSets(dir)
      const other = new URL(REDIS)
      other.pathname = "/2"
      const moved = { ...DATA, FIXTURE_REDIS_URL: other.href }
      const { code, stderr } = await worker(dir, ["up"], moved)
      assert.equal(code, 1)
      assert.match(
        stderr,
        /cache \(redis at [^ ]*\/0\).* now has cache \(redis at [^ ]*\/2\).*Run with the config and variables it was created with/,
      )
      assert.deepEqual(readSets(dir), saved)
      await assertResumed(dir, id)
      await ok(worker(dir, ["down", "--keep"], DATA))
      await ok(worker(dir, ["down"], moved))
      assert.equal(await exists(id), false)
    })

    test("a switch refused for another address leaves the running mode up", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const fakes = runtime(dir)
      const other = new URL(REDIS)
      other.pathname = "/2"
      const moved = { ...DATA, FIXTURE_REDIS_URL: other.href }
      const { code, stderr } = await worker(dir, ["up"], moved)
      assert.equal(code, 1)
      assert.match(stderr, /Run with the config and variables/)
      assert.deepEqual(await status(dir), {
        status: "running",
        mode: "fakes",
        kept: { development: id },
      })
      assert.equal(runtime(dir).pid, fakes.pid)
      await images(dir)
      await assertResumed(dir, id)
    })

    // As version 2.0.0 leaves it: no sets, and no mode in the state.
    const asOlderVersion = (dir, patch = {}) => {
      const { mode: _, ...older } = runtime(dir)
      writeRuntime(dir, { ...older, ...patch })
      rmSync(join(dir, ".worker", "sets.json"), { force: true })
    }
    const OLDER = { ...DATA, FIXTURE_NAME: "modes-older" }

    for (const [what, patch, log] of [
      ["was killed", {}, ""],
      [
        "could not drop its database",
        { status: "stopped" },
        "Could not drop resource db: Postgres at localhost:5432\n",
      ],
    ])
      test(`down reports the data of an older supervisor that ${what}`, async () => {
        const env = { ...OLDER, FIXTURE_NAME: `modes-older${log.length}` }
        const { dir, id } = await developed(env)
        const { pid } = runtime(dir)
        process.kill(pid, "SIGKILL")
        await waitFor(() => !isAlive(pid))
        asOlderVersion(dir, patch)
        writeFileSync(join(dir, ".worker", "supervisor.log"), log)
        const { code, stderr } = await worker(dir, ["down"], env)
        assert.equal(code, 1)
        assert.match(stderr, /The next `worker up` .* collects it/)
        assert.ok(await exists(id))
        await ok(worker(dir, ["up"], env))
        assert.equal(await exists(id), false)
        await ok(worker(dir, ["down"], env))
      })

    test("down succeeds after an older supervisor dropped everything", async () => {
      const dir = checkout()
      await ok(worker(dir, ["up"], OLDER))
      await ok(worker(dir, ["down"], OLDER))
      asOlderVersion(dir)
      await ok(worker(dir, ["down"], OLDER))
    })

    test("development data survives a switch while Postgres does not answer", async () => {
      const { env, proxy } = await closablePostgres()
      const { dir, id } = await developed(env)
      proxy.close()
      const { code, stderr } = await worker(dir, ["up", "--fakes"], env)
      assert.equal(code, 1)
      assert.match(stderr, /The development data .* is kept/)
      const down = await worker(dir, ["down"], env)
      assert.equal(down.code, 1, "what cannot be dropped stays on record")
      assert.match(down.stderr, /stays on record/)
      assert.equal(readSets(dir).development.id, id)
    })

    test("no owner record ever names a pid an older collector would act on", async () => {
      const { dir, id } = await developed()
      const owners = async () => {
        const records = []
        for (const options of [
          { type: "postgres", url: POSTGRES },
          { type: "redis", url: REDIS },
        ])
          records.push(...(await provider(options).list(NAME)))
        return records.filter((record) => record.id === id)
      }
      const before = await owners()
      assert.equal(before.length, 2)
      for (const { owner } of before) {
        assert.equal(owner.supervisor, runtime(dir).pid)
        assert.equal("pid" in owner, false)
      }
      await ok(worker(dir, ["up", "--fakes"], DATA))
      assert.deepEqual(await owners(), before, "a switch rewrites no record")
    })

    test("data of an env killed before any switch is collected", async () => {
      const { dir, id } = await developed()
      const { pid } = runtime(dir)
      process.kill(pid, "SIGKILL")
      await waitFor(() => !isAlive(pid))
      await collectFromAnotherCheckout()
      assert.equal(await exists(id), false)
    })

    test("a copy of a checkout that keeps no data starts an env of its own", async () => {
      const { dir, id } = await developed()
      const copy = checkout()
      cpSync(join(dir, ".worker"), join(copy, ".worker"), { recursive: true })
      await ok(worker(copy, ["up"], DATA))
      assert.notEqual(runtime(copy).id, id)
      await ok(worker(copy, ["down"], DATA))
      assert.deepEqual(await read(id), WRITTEN)
    })

    test("a copied checkout cannot reach the data of the original", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const copy = checkout()
      cpSync(join(dir, ".worker"), join(copy, ".worker"), { recursive: true })
      for (const args of [
        ["up"],
        ["up", "--fakes"],
        ["up", "--fakes", "--fresh"],
        ["down"],
        ["down", "--keep"],
        ["status", "--json"],
      ]) {
        const { code, stderr } = await worker(copy, args, DATA)
        assert.equal(code, 1, args.join(" "))
        assert.match(stderr, /names the data of .*, not of this checkout/)
      }
      assert.equal((await worker(dir, ["status"], DATA)).code, 0)
      rmSync(join(copy, ".worker"), { recursive: true })
      await ok(worker(copy, ["up"], DATA))
      assert.notEqual(runtime(copy).id, id)
      await assertResumed(dir, id)
    })

    test("data is removed without the variables that configured it, and not resumed", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const fakes = runtime(dir).id
      const { code, stderr } = await worker(dir, ["up"], MODES)
      assert.equal(code, 1)
      assert.match(
        stderr,
        /created with the resources cache \(redis at .*\), db \(postgres at .*\), and the config now has none/,
      )
      assert.deepEqual(await read(id), WRITTEN)
      await ok(worker(dir, ["down"], MODES))
      assert.equal(await exists(id), false)
      assert.equal(await exists(fakes), false)
      assert.deepEqual(readSets(dir), {})
    })

    describe("a caller puts the env back as it was", () => {
      const useFakes = async (dir, outcome) => {
        const { code } = await worker(dir, ["up", "--fakes"], {
          ...DATA,
          ...outcome,
        })
        assert.equal(code, outcome.FIXTURE_FAIL_SETUP ? 1 : 0)
      }
      for (const [how, outcome] of [
        ["after fakes ran", {}],
        ["after fakes failed", { FIXTURE_FAIL_SETUP: "1" }],
      ]) {
        test(`development was running, ${how}`, async () => {
          const { dir, id } = await developed()
          assert.deepEqual(await status(dir), {
            status: "running",
            mode: "development",
            kept: {},
          })
          await useFakes(dir, outcome)
          await ok(worker(dir, ["up"], DATA))
          const after = await status(dir)
          assert.equal(after.status, "running")
          assert.equal(after.mode, "development")
          assert.equal(runtime(dir).id, id)
          assert.deepEqual(await read(id), WRITTEN)
        })

        test(`stopped with kept data, ${how}`, async () => {
          const { dir, id } = await developed()
          await ok(worker(dir, ["down", "--keep"], DATA))
          const before = {
            status: "stopped",
            mode: undefined,
            kept: { development: id },
          }
          assert.deepEqual(await status(dir), before)
          await useFakes(dir, outcome)
          const during = await status(dir)
          assert.equal(during.kept.development, id)
          await ok(worker(dir, ["down", "--keep"], DATA))
          const after = await status(dir)
          assert.equal(after.status, "stopped")
          assert.equal(after.kept.development, id)
          await assertResumed(dir, id)
        })

        test(`absent, ${how}`, async () => {
          const dir = checkout()
          const before = { status: "absent", mode: undefined, kept: {} }
          assert.deepEqual(await status(dir), before)
          await useFakes(dir, outcome)
          const { id } = runtime(dir)
          await ok(worker(dir, ["down"], DATA))
          assert.deepEqual(await status(dir), before)
          assert.equal(await exists(id), false)
          assert.ok(!existsSync(join(dir, ".worker", "sets.json")))
        })
      }
    })

    test("down removes both sets when no supervisor runs", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const fakes = runtime(dir)
      process.kill(fakes.pid, "SIGTERM")
      await waitFor(() => !isAlive(fakes.pid))
      assert.ok(await exists(id))
      await ok(worker(dir, ["down"], DATA))
      assert.equal(await exists(id), false)
      assert.equal(await exists(fakes.id), false)
    })

    test("down stops the services of a killed supervisor before it removes data", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const fakes = runtime(dir)
      const orphans = servicePids(dir)
      process.kill(fakes.pid, "SIGKILL")
      await waitFor(() => !isAlive(fakes.pid))
      assert.ok(orphans.every(isAlive))
      await ok(worker(dir, ["down"], DATA))
      assert.ok(orphans.every((pid) => !isAlive(pid)))
      assert.equal(await exists(id), false)
      assert.equal(await exists(fakes.id), false)
    })

    test("the idle stop of the fakes removes their data only", async () => {
      const { dir, id } = await developed()
      await ok(
        worker(dir, ["up", "--fakes"], {
          ...DATA,
          WORKER_ENV_IDLE_TIMEOUT_MS: "1500",
        }),
      )
      const fakes = runtime(dir)
      await waitFor(() => !isAlive(fakes.pid))
      assert.equal(runtime(dir).stoppedBy, "idle")
      assert.equal(await exists(fakes.id), false)
      assert.deepEqual(await status(dir), {
        status: "stopped",
        mode: undefined,
        kept: { development: id },
      })
      await assertResumed(dir, id)
    })

    test("held data of a deleted checkout is collected", async () => {
      const { dir, id } = await developed()
      await ok(worker(dir, ["up", "--fakes"], DATA))
      const fakes = runtime(dir)
      process.kill(fakes.pid, "SIGTERM")
      await waitFor(() => !isAlive(fakes.pid))
      rmSync(dir, { recursive: true })
      await collectFromAnotherCheckout()
      assert.equal(await exists(id), false)
      assert.equal(await exists(fakes.id), false)
    })
  },
)

// Resources other than Postgres and Redis keep their data through a switch too.
for (const [type, { skip, env, write, read }] of Object.entries({
  mongo: {
    skip: !MONGO && "set WORKER_ENV_TEST_MONGO to a Mongo container",
    env: { FIXTURE_MONGO: MONGO },
    write: (id) => mongosh(id, "db.notes.insertOne({ note: 'written' })"),
    read: (id) => mongosh(id, "db.notes.findOne()?.note ?? 'none'"),
  },
  typesense: {
    skip:
      !(TYPESENSE && TYPESENSE_API_KEY) &&
      "set WORKER_ENV_TEST_TYPESENSE_URL and WORKER_ENV_TEST_TYPESENSE_API_KEY",
    env: {
      FIXTURE_TYPESENSE_URL: TYPESENSE,
      FIXTURE_TYPESENSE_API_KEY: TYPESENSE_API_KEY,
    },
    write: async (id) => {
      await typesense("POST", "/collections", {
        name: `${id}_notes`,
        fields: [{ name: "note", type: "string" }],
      })
      await typesense("POST", `/collections/${id}_notes/documents`, {
        id: "1",
        note: "written",
      })
    },
    read: async (id) =>
      (await typesense("GET", `/collections/${id}_notes/documents/1`)).note ??
      "none",
  },
}))
  test(
    `${type} data survives a switch to fakes and back`,
    { skip },
    async () => {
      const dir = checkout()
      const data = { ...MODES, FIXTURE_NAME: `modes-${type}`, ...env }
      await ok(worker(dir, ["up"], data))
      const { id } = runtime(dir)
      await write(id)
      assert.equal(await read(id), "written")
      await ok(worker(dir, ["up", "--fakes"], data))
      const fakes = runtime(dir).id
      assert.equal(await read(fakes), "none")
      await write(fakes)
      await ok(worker(dir, ["up"], data))
      assert.equal(runtime(dir).id, id)
      assert.equal(await read(id), "written")
      await ok(worker(dir, ["up", "--fakes", "--fresh"], data))
      assert.equal(await read(fakes), "none")
      assert.equal(await read(id), "written")
      await ok(worker(dir, ["down"], data))
      assert.equal(await read(id), "none")
    },
  )

function mongosh(database, script) {
  const {
    ok: done,
    stdout,
    stderr,
  } = capture("docker", [
    "exec",
    MONGO,
    "mongosh",
    "--quiet",
    database,
    "--eval",
    script,
  ])
  assert.ok(done, stderr)
  return stdout
}

async function typesense(method, path, body) {
  const response = await fetch(`${TYPESENSE}${path}`, {
    method,
    headers: { "x-typesense-api-key": TYPESENSE_API_KEY },
    body: body && JSON.stringify(body),
  })
  return response.json()
}
