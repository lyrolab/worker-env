const node = process.execPath
if (process.env.FIXTURE_KEY_FILE)
  process.loadEnvFile(process.env.FIXTURE_KEY_FILE)
if (process.env.FIXTURE_KEY_OVERRIDE)
  process.env.FIXTURE_IMAGES_KEY = process.env.FIXTURE_KEY_OVERRIDE
// A copy of the key under a name the config does not declare.
const IMAGES_ALIAS = process.env.FIXTURE_IMAGES_KEY ?? ""
process.env.IMAGES_INHERITED_ALIAS = IMAGES_ALIAS
const {
  FIXTURE_DUMP_ENV,
  FIXTURE_FAIL,
  FIXTURE_FAIL_INSTALL,
  FIXTURE_FAIL_SETUP,
  FIXTURE_MODES,
  FIXTURE_MONGO,
  FIXTURE_NAME,
  FIXTURE_POSTGRES_URL,
  FIXTURE_REDIS_URL,
  FIXTURE_STACK_PROJECT,
  FIXTURE_TYPESENSE_API_KEY,
  FIXTURE_TYPESENSE_URL,
} = process.env

export default {
  name: FIXTURE_NAME ?? "my-app",
  install: [
    ...(FIXTURE_DUMP_ENV ? ["env"] : []),
    FIXTURE_FAIL_INSTALL ? "false" : "echo installed >> install.txt",
  ],
  setup: [
    ...(FIXTURE_DUMP_ENV ? ["env"] : []),
    {
      command: node,
      args: ["setup.mjs"],
      env: {
        ENV_ID: "${id}",
        API_URL: "${api.url}",
        FAIL: FIXTURE_FAIL_SETUP ?? "",
        ...(FIXTURE_POSTGRES_URL && { DATABASE_URL: "${db.url}" }),
      },
    },
  ],
  resources: {
    ...(FIXTURE_POSTGRES_URL && {
      db: { type: "postgres", url: FIXTURE_POSTGRES_URL },
    }),
    ...(FIXTURE_REDIS_URL && {
      cache: { type: "redis", url: FIXTURE_REDIS_URL },
    }),
    ...(FIXTURE_MONGO && {
      documents: {
        type: "mongo",
        container: FIXTURE_MONGO,
        url: "mongodb://localhost:27017",
      },
    }),
    ...(FIXTURE_TYPESENSE_URL && {
      search: {
        type: "typesense",
        url: FIXTURE_TYPESENSE_URL,
        apiKey: FIXTURE_TYPESENSE_API_KEY,
      },
    }),
  },
  ...(FIXTURE_STACK_PROJECT && {
    stack: { compose: "docker-compose.yml", project: FIXTURE_STACK_PROJECT },
  }),
  ...(FIXTURE_MODES && {
    paidServices: {
      images: {
        key: "FIXTURE_IMAGES_KEY",
        fake: { IMAGES_URL: "${api.url}/fake-images" },
      },
    },
  }),
  startTimeoutMs: 20_000,
  services: {
    api: {
      command: node,
      args: ["server.mjs"],
      env: {
        PORT: "${port}",
        FAIL: FIXTURE_FAIL ?? "",
        IMAGES_URL: "https://images.example",
        IMAGES_ALIAS,
        DUMP_ENV: FIXTURE_DUMP_ENV ?? "",
      },
      health: "/health",
    },
    web: {
      command: node,
      args: ["server.mjs"],
      env: {
        PORT: "${port}",
        HOST: "${host}",
        SELF_ORIGIN: "${origin}",
        API_URL: "${api.url}",
      },
      browser: true,
    },
    ...(FIXTURE_MODES && {
      built: {
        command: node,
        args: ["server.mjs"],
        env: { PORT: "${port}" },
        fakesOnly: true,
      },
    }),
  },
}
