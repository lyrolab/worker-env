import assert from "node:assert/strict"
import { test } from "node:test"
import {
  ConfigError,
  fakeEnv,
  idleTimeoutMs,
  interpolate,
  paidServiceStates,
  validateConfig,
} from "../src/config.mjs"

const valid = () => ({
  name: "my-app",
  services: {
    api: { command: "node", args: ["api.mjs"], env: { PORT: "${port}" } },
    web: {
      command: "vite",
      env: { API: "${api.url}", ORIGIN: "${origin}" },
      browser: true,
    },
  },
})

test("fills defaults", () => {
  const config = validateConfig(valid())
  assert.deepEqual(config.install, [])
  assert.equal(config.services.api.health, "/")
  assert.equal(config.services.web.browser, true)
  assert.equal(config.startTimeoutMs, 180_000)
  assert.equal(config.idleTimeoutMs, 1_800_000)
})

test("the idle timeout comes from the config unless the environment overrides it", () => {
  const config = validateConfig({ ...valid(), idleTimeoutMs: 60_000 })
  assert.equal(idleTimeoutMs(config, {}), 60_000)
  assert.equal(
    idleTimeoutMs(config, { WORKER_ENV_IDLE_TIMEOUT_MS: "1500" }),
    1500,
  )
  assert.throws(
    () => idleTimeoutMs(config, { WORKER_ENV_IDLE_TIMEOUT_MS: "soon" }),
    /WORKER_ENV_IDLE_TIMEOUT_MS must be a positive integer/,
  )
  assert.throws(
    () => validateConfig({ ...valid(), idleTimeoutMs: 0 }),
    /idleTimeoutMs must be a positive integer/,
  )
})

test("string steps run through the shell", () => {
  const config = validateConfig({
    ...valid(),
    install: ["pnpm install --frozen-lockfile"],
  })
  assert.equal(config.install[0].shell, true)
  assert.equal(config.services.api.shell, false)
})

for (const [label, change, message] of [
  ["a missing name", (c) => delete c.name, /name must be a non-empty string/],
  ["a name unfit for hostnames", (c) => (c.name = "My_App"), /name must match/],
  ["no services", (c) => (c.services = {}), /at least one service/],
  [
    "a name too long for an env id",
    (c) => (c.name = "a".repeat(44)),
    /name must be at most 43 characters/,
  ],
  [
    "an unknown key",
    (c) => (c.volumes = {}),
    /config\.volumes is not a known key/,
  ],
  [
    "an unknown resource type",
    (c) => (c.resources = { db: { type: "mysql" } }),
    /resources\.db\.type must be one of postgres, mongo, redis, typesense/,
  ],
  [
    "a resource without its URL",
    (c) => (c.resources = { db: { type: "postgres" } }),
    /resources\.db\.url is required/,
  ],
  [
    "a resource with an invalid URL",
    (c) =>
      (c.resources = { db: { type: "mongo", container: "m", url: "nope" } }),
    /resources\.db\.url must be a URL/,
  ],
  [
    "an unknown resource key",
    (c) =>
      (c.resources = { cache: { type: "redis", url: "redis://r", db: 1 } }),
    /resources\.cache\.db is not a known key/,
  ],
  [
    "a resource named like a service",
    (c) => (c.resources = { api: { type: "redis", url: "redis://r" } }),
    /resources\.api has the name of a service/,
  ],
  [
    "a variable of another resource type",
    (c) => {
      c.resources = { cache: { type: "redis", url: "redis://r" } }
      c.services.api.env.X = "${cache.database}"
    },
    /unknown variable \$\{cache\.database\}/,
  ],
  [
    "an unknown service key",
    (c) => (c.services.api.port = 1),
    /services\.api\.port is not a known key/,
  ],
  [
    "an unknown variable",
    (c) => (c.services.api.env.X = "${nope}"),
    /unknown variable \$\{nope\}/,
  ],
  [
    "an unknown service variable",
    (c) => (c.services.api.env.X = "${db.url}"),
    /\$\{db\.url\}/,
  ],
  [
    "own values in setup",
    (c) => (c.setup = [{ command: "x", args: ["${port}"] }]),
    /setup uses unknown variable/,
  ],
  [
    "a paid service without its key",
    (c) => (c.paidServices = { ai: { fake: {} } }),
    /paidServices\.ai\.key must be the name of an environment variable/,
  ],
  [
    "a paid service without its fake",
    (c) => (c.paidServices = { ai: { key: "AI_KEY" } }),
    /paidServices\.ai\.fake must map names to strings/,
  ],
  [
    "a fake served only with fakes, which a missing key also needs",
    (c) => {
      c.services.api.fakesOnly = true
      c.paidServices = { ai: { key: "AI_KEY", fake: { AI: "${api.url}" } } }
    },
    /paidServices\.ai\.fake uses unknown variable \$\{api\.url\}/,
  ],
  [
    "only services for fakes",
    (c) => {
      for (const service of Object.values(c.services)) service.fakesOnly = true
    },
    /at least one service without fakesOnly/,
  ],
  [
    "a relative health path",
    (c) => (c.services.api.health = "health"),
    /health must be a path/,
  ],
]) {
  test(`rejects ${label}`, () => {
    const config = valid()
    change(config)
    assert.throws(
      () => validateConfig(config),
      (error) => error instanceof ConfigError && message.test(error.message),
    )
  })
}

test("resources fill defaults and expose their values", () => {
  const config = valid()
  config.resources = {
    db: { type: "postgres", url: "postgres://localhost" },
    cache: { type: "redis", url: "redis://localhost:6379" },
    search: { type: "typesense", url: "http://localhost:8108", apiKey: "k" },
  }
  config.setup = [{ command: "migrate", env: { DATABASE_URL: "${db.url}" } }]
  config.services.api.env.DB = "${db.database}"
  config.services.api.env.PREFIX = "${search.prefix}"
  config.services.api.env.REDIS_URL = "${cache.url}"
  const { resources } = validateConfig(config)
  assert.deepEqual(resources.db, {
    type: "postgres",
    url: "postgres://localhost",
  })
  assert.deepEqual(resources.cache, {
    type: "redis",
    url: "redis://localhost:6379",
  })
})

test("interpolates values", () => {
  assert.equal(interpolate("${a}-${b.c}", { a: "1", "b.c": "2" }), "1-2")
})

test("a stack defaults its project to the name and its ref to origin/main", () => {
  const config = validateConfig({
    ...valid(),
    stack: { compose: "docker-compose.yml" },
  })
  assert.deepEqual(config.stack, {
    compose: "docker-compose.yml",
    project: "my-app",
    ref: "origin/main",
  })
  assert.equal(validateConfig(valid()).stack, undefined)
})

test("a stack needs a compose file inside the checkout and a valid project", () => {
  const withStack = (stack) => () => validateConfig({ ...valid(), stack })
  assert.throws(withStack({}), /stack.compose must be a non-empty string/)
  assert.throws(
    withStack({ compose: "/etc/compose.yml" }),
    /stack.compose must be a path inside the checkout/,
  )
  assert.throws(
    withStack({ compose: "../compose.yml" }),
    /stack.compose must be a path inside the checkout/,
  )
  assert.throws(
    withStack({ compose: "c.yml", project: "My App" }),
    /stack.project must match/,
  )
  assert.throws(
    withStack({ compose: "c.yml", services: ["db"] }),
    /stack.services is not a known key/,
  )
})

test("setup and services may use the browser host", () => {
  const config = valid()
  config.services.api.env.HOST = "${host}"
  assert.doesNotThrow(() =>
    validateConfig({
      ...config,
      setup: [{ command: "echo", args: ["${host}"] }],
    }),
  )
  assert.throws(
    () => validateConfig({ ...valid(), install: ["echo ${host}"] }),
    /install uses unknown variable \$\{host\}/,
  )
})

test("a Redis resource needs a redis:// URL", () => {
  assert.throws(
    () =>
      validateConfig({
        ...valid(),
        resources: { cache: { type: "redis", url: "rediss://localhost:6380" } },
      }),
    /resources\.cache\.url must be a redis:\/\/ URL/,
  )
})

test("paid services that share a key are faked together", () => {
  const config = validateConfig({
    ...valid(),
    paidServices: {
      images: { key: "AI_KEY", fake: { IMAGES: "fake" } },
      text: { key: "AI_KEY", fake: { AI_KEY: "dummy", TEXT: "${api.url}" } },
      mail: { key: "MAIL_KEY", fake: {} },
    },
  })
  const states = paidServiceStates(config, "development", { MAIL_KEY: "k" })
  assert.deepEqual(
    Object.values(states).map(({ state }) => state),
    ["fake", "fake", "real"],
  )
  assert.deepEqual(fakeEnv(config, states), {
    AI_KEY: "dummy",
    IMAGES: "fake",
    TEXT: "${api.url}",
  })
})
