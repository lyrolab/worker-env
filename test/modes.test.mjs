import assert from "node:assert/strict"
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import pg from "pg"
import { passThrough } from "../src/passthrough.mjs"
import { isAlive, sleep } from "../src/process.mjs"
import { redisCommand, scanKeys } from "../src/redis.mjs"
import { provider } from "../src/resources.mjs"
import { readSets } from "../src/sets.mjs"
import { liveSupervisor } from "../src/state.mjs"
import {
  checkout,
  removeCheckouts,
  runtime,
  servicePids,
  startWorker,
  waitFor,
  worker,
} from "../support/checkouts.mjs"

const {
  WORKER_ENV_TEST_POSTGRES_URL: POSTGRES,
  WORKER_ENV_TEST_REDIS_URL: REDIS,
} = process.env
const NAME = "modes-app"
const MODES = { FIXTURE_NAME: NAME, FIXTURE_MODES: "1" }
const KEY = { FIXTURE_IMAGES_KEY: "real-key" }

after(() => removeCheckouts(MODES))

async function ok(result) {
  const { code, stdout, stderr } = await result
  assert.equal(code, 0, `${stdout}\n${stderr}`)
  return stdout
}

const images = async (dir) => {
  const response = await fetch(`${runtime(dir).services.api.url}/images`)
  return response.json()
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
    assert.equal(readSets(dir), undefined, "nothing was switched")
  })

  test("each mode keeps its id and origins, and is set up once", async () => {
    const dir = checkout()
    await ok(worker(dir, ["up"], MODES))
    const development = runtime(dir)
    await ok(worker(dir, ["up", "--fakes"], MODES))
    const fakes = runtime(dir)
    assert.notEqual(fakes.id, development.id)
    await ok(worker(dir, ["up"], MODES))
    const back = runtime(dir)
    assert.equal(back.id, development.id)
    assert.equal(
      back.services.web.origin,
      development.services.web.origin,
      "data that holds an origin stays right",
    )
    await ok(worker(dir, ["up", "--fakes"], MODES))
    assert.equal(runtime(dir).services.web.origin, fakes.services.web.origin)
    const ids = readFileSync(join(dir, "setup.txt"), "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" ")[0])
    assert.deepEqual(ids, [development.id, fakes.id])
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
      (await provider({ type: "postgres", url: POSTGRES }).list(NAME)).some(
        (record) => record.id === id,
      ) || (await scanKeys(REDIS, `${id}*`)).length > 0

    async function developed(env = DATA) {
      const dir = checkout()
      await ok(worker(dir, ["up"], env))
      const { id } = runtime(dir)
      await write(id, "written")
      return { dir, id }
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
      assert.equal(readSets(dir), undefined)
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
        assert.match(stderr, /development data is kept/)
        const broken = runtime(dir).id
        await assertResumed(dir, id)
        await ok(worker(dir, ["up", "--fakes"], DATA))
        assert.notEqual(runtime(dir).id, broken, "a half set up set is redone")
        if (broken !== id) assert.equal(await exists(broken), false)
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
        await waitFor(() => readSets(dir))
        await sleep(delayMs)
        child.kill("SIGKILL")
        for (const pid of [old, liveSupervisor(dir)])
          if (pid && isAlive(pid)) process.kill(pid, "SIGKILL")
        await done
        await assertResumed(dir, id)
      })

    test("development data survives when only the command is killed", async () => {
      const { dir, id } = await developed()
      const { child, done } = startWorker(dir, ["up", "--fakes"], DATA)
      await waitFor(() => readSets(dir))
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

    test("the env keeps running when its data cannot be held", async () => {
      const { hostname, port } = new URL(POSTGRES)
      assert.match(hostname, /^(localhost|127\.0\.0\.1)$/)
      const proxy = await passThrough(Number(port), () => {})
      const url = new URL(POSTGRES)
      url.port = proxy.port
      const env = { ...DATA, FIXTURE_POSTGRES_URL: url.href }
      const { dir, id } = await developed(env)
      const { pid } = runtime(dir)
      proxy.close()
      const { code, stderr } = await worker(dir, ["up", "--fakes"], env)
      assert.equal(code, 1)
      assert.match(stderr, /Could not switch, the env still runs as before/)
      assert.ok(isAlive(pid))
      assert.equal((await worker(dir, ["status"], env)).code, 0)
      assert.deepEqual(await read(id), WRITTEN)
      process.kill(pid, "SIGTERM")
      await waitFor(() => !isAlive(pid))
      await assertResumed(dir, id)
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

    test("the idle stop removes both sets", async () => {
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
      assert.equal(await exists(id), false)
      assert.equal(await exists(fakes.id), false)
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
