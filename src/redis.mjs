// The few RESP2 commands worker-env sends, so the package needs no Redis
// client dependency.
import { connect } from "node:net"

export class RedisError extends Error {}

const encode = (args) =>
  Buffer.concat([
    Buffer.from(`*${args.length}\r\n`),
    ...args.flatMap((arg) => {
      const bytes = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg))
      return [Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from("\r\n")]
    }),
  ])

const size = (line) => {
  const value = Number(line)
  if (!Number.isInteger(value) || value < -1)
    throw new RedisError(`Unexpected Redis length ${JSON.stringify(line)}`)
  return value
}

// Parses one reply at `offset`; returns undefined until the buffer holds all of
// it. `raw` keeps bulk strings as Buffers, for keys that are not UTF-8.
export function parseReply(buffer, offset = 0, raw = false) {
  const end = buffer.indexOf("\r\n", offset)
  if (end === -1) return undefined
  const type = String.fromCharCode(buffer[offset])
  const line = buffer.toString("utf8", offset + 1, end)
  const next = end + 2
  switch (type) {
    case "+":
      return { value: line, next }
    case "-":
      return { value: new RedisError(line), next }
    case ":":
      return { value: Number(line), next }
    case "$": {
      const length = size(line)
      if (length === -1) return { value: null, next }
      if (buffer.length < next + length + 2) return undefined
      const bytes = buffer.subarray(next, next + length)
      return {
        value: raw ? Buffer.from(bytes) : bytes.toString("utf8"),
        next: next + length + 2,
      }
    }
    case "*": {
      const count = size(line)
      if (count === -1) return { value: null, next }
      const items = []
      let at = next
      for (let index = 0; index < count; index++) {
        const item = parseReply(buffer, at, raw)
        if (!item) return undefined
        items.push(item.value)
        at = item.next
      }
      return { value: items, next: at }
    }
    default:
      throw new RedisError(`Unexpected Redis reply ${JSON.stringify(type)}`)
  }
}

function address(url) {
  const { protocol, hostname, port, username, password, pathname } = new URL(
    url,
  )
  if (protocol !== "redis:")
    throw new RedisError(`Only redis:// URLs are supported, not ${protocol}//`)
  const setup = []
  if (password)
    setup.push(
      username
        ? ["AUTH", decodeURIComponent(username), decodeURIComponent(password)]
        : ["AUTH", decodeURIComponent(password)],
    )
  const database = pathname.replace(/^\//, "")
  if (database) setup.push(["SELECT", database])
  return {
    host: hostname.replace(/^\[|\]$/g, "") || "127.0.0.1",
    port: Number(port || 6379),
    setup,
  }
}

// One connection; `AUTH` and `SELECT` succeed before any other command is
// written, so a command never runs as the wrong user or in the wrong database.
async function open(url, timeoutMs) {
  const { host, port, setup } = address(url)
  const where = `${host}:${port}`
  const socket = connect({ host, port })
  const pending = []
  let buffer = Buffer.alloc(0)
  let failure
  const fail = (error) => {
    if (failure) return
    failure = error
    socket.destroy()
    for (const { reject } of pending.splice(0)) reject(error)
  }
  socket.setTimeout(timeoutMs, () =>
    fail(new RedisError(`Redis at ${where} timed out`)),
  )
  socket.once("error", (error) =>
    fail(
      new RedisError(
        `Redis at ${where} is unreachable: ${error.code ?? error.message}`,
      ),
    ),
  )
  socket.once("close", () =>
    fail(new RedisError(`Redis at ${where} closed the connection`)),
  )
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    try {
      while (pending.length) {
        const reply = parseReply(buffer, 0, pending[0].raw)
        if (!reply) return
        buffer = buffer.subarray(reply.next)
        const { resolve, reject, name } = pending.shift()
        if (reply.value instanceof RedisError)
          reject(new RedisError(`${name} failed: ${reply.value.message}`))
        else resolve(reply.value)
      }
      if (buffer.length)
        throw new RedisError(`Redis at ${where} sent an unexpected reply`)
    } catch (error) {
      fail(error)
    }
  })
  const send = (args, raw = false) =>
    failure
      ? Promise.reject(failure)
      : new Promise((resolve, reject) => {
          pending.push({ resolve, reject, raw, name: String(args[0]) })
          socket.write(encode(args))
        })
  try {
    for (const args of setup) await send(args)
  } catch (error) {
    fail(error)
    throw error
  }
  return {
    send,
    close() {
      failure ??= new RedisError("closed")
      socket.destroy()
    },
  }
}

export async function withRedis(url, use, timeoutMs = 10_000) {
  const connection = await open(url, timeoutMs)
  try {
    return await use(connection.send)
  } finally {
    connection.close()
  }
}

export const redisCommand = (url, ...args) =>
  withRedis(url, (send) => send(args))

export async function scan(send, pattern, raw = false) {
  const keys = []
  let cursor = "0"
  do {
    const [next, batch] = await send(
      ["SCAN", cursor, "MATCH", pattern, "COUNT", "1000"],
      raw,
    )
    keys.push(...batch)
    cursor = next.toString()
  } while (cursor !== "0")
  return keys
}

export const scanKeys = (url, pattern, raw = false) =>
  withRedis(url, (send) => scan(send, pattern, raw))
