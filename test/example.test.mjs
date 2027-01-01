import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { capture, freePort } from "../src/process.mjs"
import { redisCommand } from "../src/redis.mjs"
import {
  checkout,
  removeCheckouts,
  runtime,
  worker,
} from "../support/checkouts.mjs"

const skip =
  !process.env.WORKER_ENV_TEST_COMPOSE &&
  "set WORKER_ENV_TEST_COMPOSE to start real containers"
const project = `worker-env-example-${process.pid}`
const cache = mkdtempSync(join(tmpdir(), "worker-env-example-"))
let env

after(async () => {
  if (env) await removeCheckouts(env)
  if (!skip) capture("docker", ["compose", "-p", project, "down", "--volumes"])
  rmSync(cache, { recursive: true, force: true })
})

test(
  "CI starts the shared services from a checkout whose remote cannot be cloned",
  { skip },
  async () => {
    const [postgres, redis] = [await freePort(), await freePort()]
    env = {
      CI: "true",
      XDG_CACHE_HOME: cache,
      WORKER_ENV_STACK_OWNERS_DIR: join(cache, "owners"),
      FIXTURE_MODES: "1",
      FIXTURE_NAME: "example-app",
      FIXTURE_STACK_PROJECT: project,
      FIXTURE_POSTGRES_PORT: String(postgres),
      FIXTURE_REDIS_PORT: String(redis),
      FIXTURE_POSTGRES_URL: `postgres://postgres:postgres@127.0.0.1:${postgres}`,
      FIXTURE_REDIS_URL: `redis://127.0.0.1:${redis}`,
    }
    const dir = checkout()
    for (const args of [
      ["init", "-q"],
      ["remote", "add", "origin", join(cache, "no-such-repository")],
    ])
      assert.ok(capture("git", ["-C", dir, ...args]).ok)

    const cloned = await worker(dir, ["up"], { ...env, CI: "" })
    assert.equal(cloned.code, 1)
    assert.match(cloned.stderr, /Could not clone/)

    const up = await worker(dir, ["up"], env)
    assert.equal(up.code, 0, `${up.stdout}\n${up.stderr}`)
    assert.match(
      up.stdout,
      /Starting shared postgres, redis from this checkout/,
    )
    assert.deepEqual(
      readdirSync(join(cache, "worker-env", "stacks")),
      [`${project}.lock`],
      "no second clone",
    )

    const { id } = runtime(dir)
    const note = () => redisCommand(env.FIXTURE_REDIS_URL, "GET", `${id}:note`)
    await redisCommand(env.FIXTURE_REDIS_URL, "SET", `${id}:note`, "written")
    for (const args of [["--fakes", "--fresh"], []]) {
      const switched = await worker(dir, ["up", ...args], env)
      assert.equal(switched.code, 0, `${switched.stdout}\n${switched.stderr}`)
      assert.equal(await note(), "written")
    }
    assert.equal(runtime(dir).id, id)
    assert.equal((await worker(dir, ["down"], env)).code, 0)
    assert.equal(await note(), null)
  },
)
