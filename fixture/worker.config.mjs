const node = process.execPath
const {
  FIXTURE_FAIL,
  FIXTURE_FAIL_INSTALL,
  FIXTURE_FAIL_SETUP,
  FIXTURE_MODES,
  FIXTURE_NAME,
  FIXTURE_POSTGRES_URL,
  FIXTURE_REDIS_URL,
  FIXTURE_STACK_PROJECT,
} = process.env

export default {
  name: FIXTURE_NAME ?? "my-app",
  install: [FIXTURE_FAIL_INSTALL ? "false" : "echo installed >> install.txt"],
  setup: [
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
      },
      health: "/health",
    },
    web: {
      command: node,
      args: ["server.mjs"],
      env: { PORT: "${port}", SELF_ORIGIN: "${origin}", API_URL: "${api.url}" },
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
