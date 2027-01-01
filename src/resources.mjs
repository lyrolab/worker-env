// Per-env resources on the shared containers. Every create, record and drop
// refuses names outside the env id pattern, so resources nobody created through
// worker-env stay out of reach.
import pg from "pg"
import { captureWithin } from "./process.mjs"
import { scan, withRedis } from "./redis.mjs"

const ENV_ID_PATTERN = /^[a-z][a-z0-9-]*_worker_[0-9a-f]{12}$/
const OWNER = "_worker_owner"

export class ResourceError extends Error {}

export function assertEnvId(id) {
  if (typeof id !== "string" || !ENV_ID_PATTERN.test(id))
    throw new ResourceError(`Refusing non-worker name ${JSON.stringify(id)}`)
}

// `name` is a validated config name: lowercase letters, digits and `-` only.
const idsOf = (name) => new RegExp(`^${name}_worker_[0-9a-f]{12}`)

function parseOwner(text) {
  try {
    return JSON.parse(text) ?? undefined
  } catch {
    return undefined
  }
}

const EXEC_LIMIT_S = 30
// SIGKILL comes second: on its own it ends timeout(1) too, which leaves a zombie in
// the container.
const TIMEOUT = ["timeout", "-k", "5", String(EXEC_LIMIT_S)]
// 124 from GNU, 143 from BusyBox.
const TIMED_OUT = [124, 143]
// Also what a lack of memory gives.
const KILLED = 137

// The container ends a command first: killing `docker` alone would leave the
// command running in there.
const docker = (args) =>
  captureWithin((EXEC_LIMIT_S + 10) * 1000, "docker", args)

async function assertContainer(container, label) {
  const running = await docker([
    "inspect",
    "-f",
    "{{.State.Running}}",
    container,
  ])
  if (running.timedOut)
    throw new ResourceError(`${label}: docker does not answer.`)
  if (running.stdout !== "true")
    throw new ResourceError(`${label}: container ${container} is not running.`)
}

async function dockerExec(container, args) {
  const { ok, code, timedOut, stdout, stderr } = await docker([
    "exec",
    container,
    ...TIMEOUT,
    ...args,
  ])
  if (timedOut || TIMED_OUT.includes(code))
    throw new ResourceError(
      `${args[0]} in ${container} did not finish within ${EXEC_LIMIT_S} s`,
    )
  if (code === KILLED)
    throw new ResourceError(
      `${args[0]} in ${container} was killed, by its time limit or for lack of memory`,
    )
  if (!ok)
    throw new ResourceError(
      `${args[0]} in ${container} failed: ${stderr || stdout}`,
    )
  return stdout
}

function databaseUrl(base, database) {
  const url = new URL(base)
  url.pathname = `/${database}`
  return url.href
}

const quoteLiteral = (text) => `'${text.replaceAll("'", "''")}'`

const where = (url, defaultPort = "") => {
  const { hostname, port } = new URL(url)
  return `${hostname}:${port || defaultPort}`
}

async function query(url, sql) {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
    query_timeout: 120_000,
  })
  client.on("error", () => {})
  try {
    await client.connect()
    return (await client.query(sql)).rows
  } catch (error) {
    throw new ResourceError(
      `Postgres at ${where(url)}: ${error.message || error.code}`,
    )
  } finally {
    await client.end().catch(() => {})
  }
}

function postgres({ url }) {
  const admin =
    new URL(url).pathname.length > 1 ? url : databaseUrl(url, "postgres")
  const sql = (text) => query(admin, text)
  const provider = {
    address: where(url, "5432"),
    async check(label) {
      try {
        await sql("SELECT 1")
      } catch (error) {
        throw new ResourceError(`${label}: ${error.message}`)
      }
    },
    values: (id) => ({ database: id, url: databaseUrl(url, id) }),
    async create(id, owner) {
      assertEnvId(id)
      await sql(`CREATE DATABASE "${id}"`)
      await provider.recordOwner(id, owner)
    },
    async recordOwner(id, owner) {
      assertEnvId(id)
      await sql(
        `COMMENT ON DATABASE "${id}" IS ${quoteLiteral(JSON.stringify(owner))}`,
      )
    },
    async drop(id) {
      assertEnvId(id)
      await sql(`DROP DATABASE IF EXISTS "${id}" WITH (FORCE)`)
    },
    async list(name) {
      const rows = await sql(
        `SELECT datname AS id, shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname LIKE '${name}\\_worker\\_%'`,
      )
      return rows
        .filter(({ id }) => ENV_ID_PATTERN.test(id) && idsOf(name).test(id))
        .map(({ id, comment }) => ({ id, owner: parseOwner(comment) }))
    },
  }
  return provider
}

function mongo({ container, url }) {
  const mongosh = (database, script) =>
    dockerExec(container, ["mongosh", "--quiet", database, "--eval", script])
  const provider = {
    address: `${where(url, "27017")} in ${container}`,
    check: (label) => assertContainer(container, label),
    values: (id) => ({ database: id, url: databaseUrl(url, id) }),
    // Mongo creates a database on its first write, the owner record.
    create: (id, owner) => provider.recordOwner(id, owner),
    async recordOwner(id, owner) {
      assertEnvId(id)
      await mongosh(
        id,
        `db.getCollection("${OWNER}").replaceOne({ _id: "owner" }, ${JSON.stringify(owner)}, { upsert: true })`,
      )
    },
    async drop(id) {
      assertEnvId(id)
      await mongosh(id, "db.dropDatabase()")
    },
    async list(name) {
      const databases = JSON.parse(
        await mongosh(
          "admin",
          `JSON.stringify(db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.map((d) => d.name).filter((n) => n.startsWith("${name}_worker_")).map((n) => [n, db.getSiblingDB(n).getCollection("${OWNER}").findOne({ _id: "owner" }, { _id: 0 })]))`,
        ),
      )
      return databases
        .filter(([id]) => ENV_ID_PATTERN.test(id) && idsOf(name).test(id))
        .map(([id, owner]) => ({ id, owner: owner ?? undefined }))
    },
  }
  return provider
}

function redis({ url }) {
  const ownerKey = (id) => `${id}:${OWNER}`
  const connected = async (label, use) => {
    try {
      return await withRedis(url, use)
    } catch (error) {
      throw new ResourceError(
        label ? `${label}: ${error.message}` : error.message,
      )
    }
  }
  const provider = {
    address: `${where(url, "6379")}/${new URL(url).pathname.slice(1) || "0"}`,
    check: (label) => connected(label, (send) => send(["PING"])),
    values: (id) => ({ prefix: id, url }),
    create: (id, owner) => provider.recordOwner(id, owner),
    async recordOwner(id, owner) {
      assertEnvId(id)
      await connected(undefined, (send) =>
        send(["SET", ownerKey(id), JSON.stringify(owner)]),
      )
    },
    // Ids are unique and every key of the env starts with its id, so the id
    // alone is a safe pattern. The owner key goes last: if teardown fails
    // halfway, collection still finds the env and finishes it.
    async drop(id) {
      assertEnvId(id)
      const owner = Buffer.from(ownerKey(id))
      await connected(undefined, async (send) => {
        const keys = (await scan(send, `${id}*`, true)).filter(
          (key) => !key.equals(owner),
        )
        for (let index = 0; index < keys.length; index += 500)
          await send(["UNLINK", ...keys.slice(index, index + 500)])
        await send(["UNLINK", owner])
      })
    },
    list: (name) =>
      connected(undefined, async (send) => {
        const keys = await scan(send, `${name}_worker_*`)
        const ids = [
          ...new Set(
            keys.map((key) => idsOf(name).exec(key)?.[0]).filter(Boolean),
          ),
        ]
        const records = []
        for (const id of ids)
          records.push({
            id,
            owner: parseOwner(await send(["GET", ownerKey(id)])),
          })
        return records
      }),
  }
  return provider
}

function typesense({ url, apiKey }) {
  const base = url.replace(/\/+$/, "")
  async function api(method, path, body) {
    let response
    try {
      response = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-typesense-api-key": apiKey,
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      throw new ResourceError(
        `Typesense at ${base} is unreachable: ${error.cause?.code ?? error.message}`,
      )
    }
    const text = await response.text()
    if (!response.ok)
      throw new ResourceError(
        `Typesense ${method} ${path} failed (${response.status}): ${text}`,
      )
    return JSON.parse(text)
  }
  const ownerCollection = (id) => `${id}_${OWNER}`
  const names = async () => ({
    collections: (await api("GET", "/collections")).map(({ name }) => name),
    aliases: (await api("GET", "/aliases")).aliases.map(({ name }) => name),
  })
  const provider = {
    address: `${new URL(base).host}${new URL(base).pathname}`,
    async check(label) {
      try {
        await api("GET", "/health")
      } catch (error) {
        throw new ResourceError(`${label}: ${error.message}`)
      }
    },
    values: (id) => ({ prefix: `${id}_` }),
    async create(id, owner) {
      assertEnvId(id)
      await api("POST", "/collections", {
        name: ownerCollection(id),
        fields: [{ name: "owner", type: "string", index: false }],
      })
      await provider.recordOwner(id, owner)
    },
    async recordOwner(id, owner) {
      assertEnvId(id)
      await api(
        "POST",
        `/collections/${ownerCollection(id)}/documents?action=upsert`,
        { id: "owner", owner: JSON.stringify(owner) },
      )
    },
    async drop(id) {
      assertEnvId(id)
      const prefix = `${id}_`
      const { collections, aliases } = await names()
      for (const alias of aliases.filter((n) => n.startsWith(prefix)))
        await api("DELETE", `/aliases/${encodeURIComponent(alias)}`)
      for (const collection of collections.filter((n) => n.startsWith(prefix)))
        await api("DELETE", `/collections/${encodeURIComponent(collection)}`)
    },
    async list(name) {
      const { collections, aliases } = await names()
      const ids = [
        ...new Set(
          [...collections, ...aliases]
            .map((n) => idsOf(name).exec(n)?.[0])
            .filter((id) => id && ENV_ID_PATTERN.test(id)),
        ),
      ]
      return Promise.all(
        ids.map(async (id) => {
          const document = await api(
            "GET",
            `/collections/${ownerCollection(id)}/documents/owner`,
          ).catch(() => undefined)
          return { id, owner: parseOwner(document?.owner) }
        }),
      )
    },
  }
  return provider
}

// `keys` maps each option to its default; `undefined` marks it required.
// `values` are the names a resource exposes as `${<resource>.<value>}`.
// `volatile` data may be lost when its server restarts.
// A provider's `address` tells one place for data from another, without
// credentials.
export const RESOURCE_TYPES = {
  postgres: {
    keys: { url: undefined },
    values: ["database", "url"],
    create: postgres,
  },
  mongo: {
    keys: { container: undefined, url: undefined },
    values: ["database", "url"],
    create: mongo,
  },
  redis: {
    keys: { url: undefined },
    values: ["prefix", "url"],
    volatile: true,
    create: redis,
  },
  typesense: {
    keys: { url: undefined, apiKey: undefined },
    values: ["prefix"],
    create: typesense,
  },
}

export const provider = (resource) =>
  RESOURCE_TYPES[resource.type].create(resource)
