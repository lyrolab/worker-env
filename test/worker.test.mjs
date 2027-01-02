import assert from "node:assert/strict"
import { randomInt } from "node:crypto"
import { once } from "node:events"
import { readFileSync, writeFileSync } from "node:fs"
import { connect, createServer } from "node:net"
import { hostname } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { heldPort, isAlive, sleep } from "../src/process.mjs"
import pg from "pg"
import { redisCommand, scanKeys } from "../src/redis.mjs"
import { provider } from "../src/resources.mjs"
import {
  checkout,
  removeCheckouts,
  runtime,
  servicePids,
  waitFor,
  worker,
} from "../support/checkouts.mjs"

const ORIGIN = /http:\/\/my-app-worker-([0-9a-f]{12})\.my-app\.localhost:\d+/
const envId = (hex) => `my-app_worker_${hex}`

const {
  WORKER_ENV_TEST_POSTGRES_URL: POSTGRES,
  WORKER_ENV_TEST_REDIS_URL: REDIS,
} = process.env
const IDLE = { WORKER_ENV_IDLE_TIMEOUT_MS: "1500" }

async function getJson(url) {
  const response = await fetch(url)
  assert.equal(response.status, 200)
  return response.json()
}

async function psql(sql) {
  const url = new URL(POSTGRES)
  url.pathname = "/postgres"
  const client = new pg.Client({ connectionString: url.href })
  await client.connect()
  try {
    const { rows } = await client.query({ text: sql, rowMode: "array" })
    return String(rows[0]?.[0] ?? "")
  } finally {
    await client.end()
  }
}

const redis = async (...args) => String(await redisCommand(REDIS, ...args))

const postgres = () => provider({ type: "postgres", url: POSTGRES })

const databaseUrl = (id) => {
  const url = new URL(POSTGRES)
  url.pathname = `/${id}`
  return url.href
}

const hasDatabase = async (id) =>
  (await postgres().list("my-app")).some((record) => record.id === id)

const redisKeys = (pattern) => scanKeys(REDIS, pattern)

const openWebSocket = (origin) =>
  new Promise((done, reject) => {
    const socket = new WebSocket(`${origin.replace("http", "ws")}/hmr`)
    socket.onopen = () => done(socket)
    socket.onerror = () => reject(new Error(`WebSocket to ${origin} failed`))
  })

after(() => removeCheckouts())

test("no other supervisor gets a private port between its release and the service", async () => {
  const { port, release } = await heldPort()
  const pair = { from: port, to: port + 2 }
  await assert.rejects(heldPort(pair), /No free port/)
  await release()
  await assert.rejects(heldPort(pair), /No free port/)
})

// What a server on `port` says to a local client within a second, undefined
// when none listens.
const greeting = (port) =>
  new Promise((done) => {
    let text = ""
    const socket = connect(port, "127.0.0.1")
    const settle = (result) => {
      clearTimeout(timer)
      socket.destroy()
      done(result)
    }
    const timer = setTimeout(() => settle(text), 1000)
    socket
      .setEncoding("utf8")
      .on("data", (chunk) => (text += chunk))
      .once("end", () => settle(text))
      .once("error", () => settle(undefined))
  })

async function unusedPair() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const from = 24_000 + 2 * randomInt(4_000)
    const greetings = [await greeting(from), await greeting(from + 1)]
    if (greetings.every((text) => text === undefined)) return from
  }
  throw new Error("No unused pair of ports in 20 attempts")
}

// macOS lets a server listen on 127.0.0.1 at a port that another one serves on
// every address, and then sends it the local clients of the other.
for (const address of ["0.0.0.0", "::"])
  for (const [which, offset] of [
    ["private port", 0],
    ["port next to it", 1],
  ])
    test(`a program on ${address} keeps its clients when it has the ${which}`, async () => {
      const from = await unusedPair()
      const pair = { from, to: from + 2 }
      const program = createServer((client) => client.end("the program"))
      program.listen(from + offset, address)
      await once(program, "listening")
      const held = await heldPort(pair).catch(() => undefined)
      const heard = await greeting(from + offset)
      await held?.release()
      program.close()
      await once(program, "close")
      assert.equal(heard, "the program")
      assert.equal(held, undefined, "the pair is skipped")

      const free = await heldPort(pair)
      await free.release()
      assert.equal(free.port, from, "only the program made it skip the pair")
    })

test("the system never hands out a private port", async () => {
  const { port, release } = await heldPort()
  await release()
  assert.ok(port >= 20_000 && port < 24_000)
  const server = createServer().listen(0, "127.0.0.1")
  await once(server, "listening")
  assert.ok(server.address().port >= 24_000)
  server.close()
})

describe("worker up", () => {
  test("nothing can take a service's private port during setup", async () => {
    const dir = checkout()
    writeFileSync(
      join(dir, "take-port.mjs"),
      `import { readFileSync } from "node:fs"
import { createServer } from "node:net"
const { services } = JSON.parse(readFileSync(".worker/runtime.json", "utf8"))
createServer()
  .once("error", ({ code }) => process.exit(code === "EADDRINUSE" ? 0 : 1))
  .listen(services.api.privatePort, "127.0.0.1", () => process.exit(1))
`,
    )
    writeFileSync(
      join(dir, "worker.config.mjs"),
      `export default {
  name: "my-app",
  setup: [{ command: process.execPath, args: ["take-port.mjs"] }],
  services: {
    api: {
      command: process.execPath,
      args: ["server.mjs"],
      env: { PORT: "\${port}" },
      health: "/health",
    },
  },
}
`,
    )
    const { code, stderr } = await worker(dir, ["up"])
    assert.equal(code, 0, stderr)
  })

  test("starts a healthy env, is idempotent, and stops on down", async () => {
    const dir = checkout()

    const first = await worker(dir, ["up"])
    assert.equal(first.code, 0, first.stderr)
    const [origin, hex] = ORIGIN.exec(first.stdout)
    const id = envId(hex)
    const env = runtime(dir)
    assert.equal(env.id, id)
    assert.equal(env.status, "running")
    assert.equal(env.services.web.origin, origin)
    assert.equal(env.services.api.origin, env.services.api.url)
    assert.equal(
      readFileSync(join(dir, "setup.txt"), "utf8"),
      `${id} ${env.services.api.url}\n`,
    )

    assert.equal((await getJson(`${origin}/`)).app, "fixture")
    assert.deepEqual(await getJson(`${origin}/api`), {
      ok: true,
      body: '{"ok":true}',
    })
    assert.deepEqual(
      await getJson(`${origin}/self`),
      { ok: true, body: '{"ok":true}' },
      "a service reaches its own *.localhost origin",
    )

    const second = await worker(dir, ["up"])
    assert.equal(second.code, 0, second.stderr)
    assert.match(second.stdout, /Already running/)
    assert.equal(ORIGIN.exec(second.stdout)[0], origin)
    assert.equal(readFileSync(join(dir, "install.txt"), "utf8"), "installed\n")

    const status = await worker(dir, ["status", "--json"])
    assert.equal(status.code, 0)
    assert.equal(JSON.parse(status.stdout).id, id)

    const pids = [env.pid, ...servicePids(dir)]
    const down = await worker(dir, ["down"])
    assert.equal(down.code, 0, down.stderr)
    assert.ok(
      pids.every((pid) => !isAlive(pid)),
      "supervisor and services stopped",
    )
    assert.equal(runtime(dir).status, "stopped")
    assert.equal((await worker(dir, ["status"])).code, 1)
    assert.equal((await worker(dir, ["down"])).code, 0)
  })

  for (const name of ["my-app", "my-app-", "a".repeat(43)])
    test(`serves ${name} on a valid hostname and keeps the id's form`, async () => {
      const dir = checkout()
      const env = { FIXTURE_NAME: name }
      const up = await worker(dir, ["up"], env)
      assert.equal(up.code, 0, up.stderr)
      const { id, services } = runtime(dir)
      assert.match(id, new RegExp(`^${name}_worker_[0-9a-f]{12}$`))

      const { origin } = services.web
      const { host, hostname } = new URL(origin)
      for (const label of hostname.split("."))
        assert.match(label, /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/)
      assert.equal(hostname.split(".")[0], id.replaceAll("_", "-"))
      assert.deepEqual(await getJson(`${origin}/host`), {
        host: hostname,
        origin,
        requested: host,
      })
      assert.equal((await worker(dir, ["down"], env)).code, 0)
    })

  test("concurrent ups in one checkout share one env", async () => {
    const dir = checkout()
    const results = await Promise.all([
      worker(dir, ["up"]),
      worker(dir, ["up"]),
    ])
    for (const result of results) assert.equal(result.code, 0, result.stderr)
    const ids = results.map((result) => envId(ORIGIN.exec(result.stdout)[1]))
    assert.equal(ids[0], ids[1])
    await worker(dir, ["down"])
  })

  test("runs two envs from separate checkouts side by side", async () => {
    const dirs = [checkout(), checkout()]
    const results = await Promise.all(dirs.map((dir) => worker(dir, ["up"])))
    for (const result of results) assert.equal(result.code, 0, result.stderr)
    const [a, b] = dirs.map(runtime)
    assert.notEqual(a.id, b.id)
    assert.notEqual(a.services.web.port, b.services.web.port)
    for (const env of [a, b])
      assert.equal(
        (await getJson(`${env.services.web.origin}/`)).app,
        "fixture",
      )

    assert.equal((await worker(dirs[0], ["down"])).code, 0)
    assert.equal(
      (await worker(dirs[1], ["status"])).code,
      0,
      "the other env keeps running",
    )
    assert.equal((await worker(dirs[1], ["down"])).code, 0)
  })

  test("a service failing at startup tears the env down", async () => {
    const dir = checkout()
    const result = await worker(dir, ["up"], { FIXTURE_FAIL: "start" })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /api exited \(1\)/)
    const env = runtime(dir)
    assert.equal(env.status, "failed")
    await waitFor(() => !isAlive(env.pid))
    assert.ok(servicePids(dir).every((pid) => !isAlive(pid)))
    assert.equal((await worker(dir, ["status"])).code, 1)
  })

  test("a service exiting later tears the env down", async () => {
    const dir = checkout()
    const result = await worker(dir, ["up"], { FIXTURE_FAIL: "later" })
    assert.equal(result.code, 0, result.stderr)
    const { pid } = runtime(dir)
    const pids = servicePids(dir)
    await waitFor(() => !isAlive(pid))
    assert.equal(runtime(dir).status, "failed")
    assert.match(runtime(dir).error, /api exited/)
    assert.ok(
      pids.every((service) => !isAlive(service)),
      "the healthy web service stopped too",
    )

    const again = await worker(dir, ["up"])
    assert.equal(again.code, 0, again.stderr)
    assert.notEqual(runtime(dir).id, undefined)
    await worker(dir, ["down"])
  })
})

describe("worker up with resources", () => {
  test("an unreachable resource fails up and names it", async () => {
    const dir = checkout()
    const result = await worker(dir, ["up"], {
      FIXTURE_POSTGRES_URL: "postgres://u:p@127.0.0.1:9",
    })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /resources\.db: Postgres at 127\.0\.0\.1:9: /)
    assert.equal(runtime(dir).status, "failed")
  })

  test(
    "creates the database before setup, records its owner and drops it on down",
    {
      skip:
        !POSTGRES && "set WORKER_ENV_TEST_POSTGRES_URL to a Postgres server",
    },
    async () => {
      const dir = checkout()
      const db = postgres()
      const result = await worker(dir, ["up"], {
        FIXTURE_POSTGRES_URL: POSTGRES,
      })
      assert.equal(result.code, 0, result.stderr)
      const env = runtime(dir)
      const url = databaseUrl(env.id)
      assert.deepEqual(env.resources, {
        db: { type: "postgres", database: env.id, url },
      })
      assert.equal(
        readFileSync(join(dir, "setup.txt"), "utf8"),
        `${env.id} ${env.services.api.url} ${url}\n`,
      )
      const [record] = (await db.list("my-app")).filter(
        ({ id }) => id === env.id,
      )
      assert.deepEqual(record.owner, {
        host: hostname(),
        supervisor: env.pid,
        root: dir,
        groups: servicePids(dir),
      })

      assert.equal((await worker(dir, ["down"])).code, 0)
      assert.ok(!(await db.list("my-app")).some(({ id }) => id === env.id))
    },
  )

  test(
    "a failing service drops the database",
    {
      skip:
        !POSTGRES && "set WORKER_ENV_TEST_POSTGRES_URL to a Postgres server",
    },
    async () => {
      const dir = checkout()
      const result = await worker(dir, ["up"], {
        FIXTURE_POSTGRES_URL: POSTGRES,
        FIXTURE_FAIL: "start",
      })
      assert.equal(result.code, 1)
      const { id } = runtime(dir)
      const db = postgres()
      assert.ok(!(await db.list("my-app")).some((record) => record.id === id))
    },
  )
})

describe("idle stop", () => {
  test("stops an env with no connection for the idle timeout", async () => {
    const dir = checkout()
    const result = await worker(dir, ["up"], {
      WORKER_ENV_IDLE_TIMEOUT_MS: "5000",
    })
    assert.equal(result.code, 0, result.stderr)
    const env = runtime(dir)
    assert.equal(env.idleTimeoutMs, 5000)

    const status = await worker(dir, ["status"])
    assert.match(
      status.stdout,
      /Idle; it stops in [1-5]s unless a connection opens/,
    )
    const json = JSON.parse((await worker(dir, ["status", "--json"])).stdout)
    assert.ok(json.idleStopInMs > 0 && json.idleStopInMs <= 5000)

    const pids = servicePids(dir)
    await waitFor(() => !isAlive(env.pid))
    assert.equal(runtime(dir).status, "stopped")
    assert.equal(runtime(dir).stoppedBy, "idle")
    assert.ok(pids.every((pid) => !isAlive(pid)))
  })

  test("an open WebSocket keeps the env alive until it closes", async () => {
    const dir = checkout()
    const result = await worker(dir, ["up"], IDLE)
    assert.equal(result.code, 0, result.stderr)
    const env = runtime(dir)
    const socket = await openWebSocket(env.services.web.origin)

    await sleep(4000)
    assert.ok(isAlive(env.pid), "the WebSocket holds the env")
    const status = await worker(dir, ["status"])
    assert.equal(status.code, 0)
    assert.match(status.stdout, /Connections are open; it stops 2s after/)
    assert.equal(
      JSON.parse((await worker(dir, ["status", "--json"])).stdout).idleStopInMs,
      null,
    )

    socket.close()
    await waitFor(() => !isAlive(env.pid))
    assert.equal(runtime(dir).stoppedBy, "idle")
  })

  test(
    "drops the database of an idle env",
    {
      skip:
        !POSTGRES && "set WORKER_ENV_TEST_POSTGRES_URL to a Postgres server",
    },
    async () => {
      const dir = checkout()
      const result = await worker(dir, ["up"], {
        ...IDLE,
        FIXTURE_POSTGRES_URL: POSTGRES,
      })
      assert.equal(result.code, 0, result.stderr)
      const env = runtime(dir)
      assert.ok(await hasDatabase(env.id))
      await waitFor(() => !isAlive(env.pid))
      assert.ok(!(await hasDatabase(env.id)))
    },
  )
})

describe("collection on up", () => {
  test("stops the services a killed supervisor left in this checkout", async () => {
    const dir = checkout()
    assert.equal((await worker(dir, ["up"])).code, 0)
    const { pid } = runtime(dir)
    const pids = servicePids(dir)
    process.kill(pid, "SIGKILL")
    await waitFor(() => !isAlive(pid))
    assert.ok(pids.every(isAlive), "services outlive a killed supervisor")

    const again = await worker(dir, ["up"])
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stdout, /Stopping orphaned process group/)
    assert.ok(pids.every((service) => !isAlive(service)))
    assert.notEqual(runtime(dir).pid, pid)
    await worker(dir, ["down"])
  })

  test(
    "collects the database, Redis keys and process groups of a killed supervisor",
    {
      skip:
        !(POSTGRES && REDIS) &&
        "set WORKER_ENV_TEST_POSTGRES_URL and WORKER_ENV_TEST_REDIS_URL",
    },
    async () => {
      const resources = {
        FIXTURE_POSTGRES_URL: POSTGRES,
        FIXTURE_REDIS_URL: REDIS,
      }
      const [live, killed, next] = [checkout(), checkout(), checkout()]
      await redis("SET", "my-app:owner", "kept")
      await psql('CREATE DATABASE "my-app"')
      try {
        for (const dir of [live, killed])
          assert.equal((await worker(dir, ["up"], resources)).code, 0)
        const [a, b] = [runtime(live), runtime(killed)]
        await redis("SET", `${b.id}:jobs`, "1")
        const orphans = servicePids(killed)
        process.kill(b.pid, "SIGKILL")
        await waitFor(() => !isAlive(b.pid))

        const result = await worker(next, ["up"], resources)
        assert.equal(result.code, 0, result.stderr)
        assert.match(result.stdout, new RegExp(`Collecting worker env ${b.id}`))
        assert.ok(
          orphans.every((pid) => !isAlive(pid)),
          "orphans stopped",
        )
        assert.ok(!(await hasDatabase(b.id)), "database dropped")
        assert.deepEqual(await redisKeys(`${b.id}*`), [], "Redis keys deleted")

        assert.equal((await worker(live, ["status"])).code, 0, "live env kept")
        assert.ok(await hasDatabase(a.id))
        assert.notDeepEqual(await redisKeys(`${a.id}*`), [])
        assert.ok(servicePids(live).every(isAlive))
        assert.equal(
          await redis("GET", "my-app:owner"),
          "kept",
          "keys of no env untouched",
        )
        assert.equal(
          await psql(
            "SELECT count(*) FROM pg_database WHERE datname = 'my-app'",
          ),
          "1",
          "a database of no env untouched",
        )
      } finally {
        await Promise.all([live, next].map((dir) => worker(dir, ["down"])))
        await redis("DEL", "my-app:owner")
        await psql('DROP DATABASE "my-app"')
      }
    },
  )
})
