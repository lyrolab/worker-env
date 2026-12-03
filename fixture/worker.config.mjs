const node = process.execPath
const { FIXTURE_FAIL, FIXTURE_POSTGRES_URL, FIXTURE_REDIS_URL } = process.env

export default {
  name: "my-app",
  install: ["echo installed >> install.txt"],
  setup: [
    {
      command: node,
      args: ["setup.mjs"],
      env: {
        ENV_ID: "${id}",
        API_URL: "${api.url}",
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
  startTimeoutMs: 20_000,
  services: {
    api: {
      command: node,
      args: ["server.mjs"],
      env: { PORT: "${port}", FAIL: FIXTURE_FAIL ?? "" },
      health: "/health",
    },
    web: {
      command: node,
      args: ["server.mjs"],
      env: { PORT: "${port}", SELF_ORIGIN: "${origin}", API_URL: "${api.url}" },
      browser: true,
    },
  },
}
