// The few RESP2 commands worker-env sends, over one connection per call, so
// the package needs no Redis client dependency.
import { connect } from "node:net"

export class RedisError extends Error {}

function encode(args) {
  return `*${args.length}\r\n${args
    .map((arg) => `$${Buffer.byteLength(String(arg))}\r\n${arg}\r\n`)
    .join("")}`
}

// Parses one reply at `offset`; returns undefined until the buffer holds all of it.
export function parseReply(buffer, offset = 0) {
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
      const length = Number(line)
      if (length === -1) return { value: null, next }
      if (buffer.length < next + length + 2) return undefined
      return {
        value: buffer.toString("utf8", next, next + length),
        next: next + length + 2,
      }
    }
    case "*": {
      const count = Number(line)
      if (count === -1) return { value: null, next }
      const items = []
      let at = next
      for (let index = 0; index < count; index++) {
        const item = parseReply(buffer, at)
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

function connection(url) {
  const { hostname, port, username, password, pathname } = new URL(url)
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

// Sends `commands` in order and resolves with their replies. A Redis error
// reply rejects, naming the command.
export function redisCommands(url, commands, timeoutMs = 10_000) {
  const { host, port, setup } = connection(url)
  const all = [...setup, ...commands]
  return new Promise((done, fail) => {
    const socket = connect({ host, port })
    let buffer = Buffer.alloc(0)
    const replies = []
    const finish = (error) => {
      socket.destroy()
      if (error) fail(error)
      else done(replies.slice(setup.length))
    }
    socket.setTimeout(timeoutMs, () =>
      finish(new RedisError(`Redis at ${host}:${port} timed out`)),
    )
    socket.once("error", (error) =>
      finish(
        new RedisError(
          `Redis at ${host}:${port} is unreachable: ${error.code ?? error.message}`,
        ),
      ),
    )
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const reply = parseReply(buffer)
        if (!reply) return
        buffer = buffer.subarray(reply.next)
        if (reply.value instanceof RedisError) {
          const command = all[replies.length][0]
          return finish(
            new RedisError(`${command} failed: ${reply.value.message}`),
          )
        }
        replies.push(reply.value)
        if (replies.length === all.length) return finish()
      }
    })
    socket.write(all.map(encode).join(""))
  })
}

export const redisCommand = async (url, ...args) =>
  (await redisCommands(url, [args]))[0]

export async function scanKeys(url, pattern) {
  const keys = []
  let cursor = "0"
  do {
    const [next, batch] = await redisCommand(
      url,
      "SCAN",
      cursor,
      "MATCH",
      pattern,
      "COUNT",
      "1000",
    )
    keys.push(...batch)
    cursor = next
  } while (cursor !== "0")
  return keys
}
