import assert from "node:assert/strict"
import { createServer } from "node:net"
import { after, test } from "node:test"
import {
  RedisError,
  parseReply,
  redisCommand,
  scanKeys,
} from "../src/redis.mjs"

const parse = (text, raw) => parseReply(Buffer.from(text), 0, raw)?.value

test("parses every RESP2 reply type", () => {
  assert.equal(parse("+OK\r\n"), "OK")
  assert.equal(parse(":42\r\n"), 42)
  assert.equal(parse("$3\r\nhé\r\n"), "hé")
  assert.equal(parse("$4\r\na\r\nb\r\n"), "a\r\nb")
  assert.equal(parse("$-1\r\n"), null)
  assert.deepEqual(parse("*2\r\n$1\r\n0\r\n*2\r\n$1\r\na\r\n$1\r\nb\r\n"), [
    "0",
    ["a", "b"],
  ])
  assert.ok(parse("-ERR nope\r\n") instanceof RedisError)
})

test("keeps bulk strings as bytes on request", () => {
  const reply = parseReply(
    Buffer.concat([
      Buffer.from("$2\r\n"),
      Buffer.from([0xff, 0x00]),
      Buffer.from("\r\n"),
    ]),
    0,
    true,
  )
  assert.deepEqual(reply.value, Buffer.from([0xff, 0x00]))
})

test("waits for a reply to arrive whole", () => {
  assert.equal(parseReply(Buffer.from("$5\r\nab")), undefined)
  assert.equal(parseReply(Buffer.from("*2\r\n$1\r\na\r\n")), undefined)
  assert.equal(parseReply(Buffer.from("+OK")), undefined)
})

test("rejects unknown reply types and lengths", () => {
  assert.throws(() => parse("%2\r\n"), RedisError)
  assert.throws(() => parse("$x\r\n"), RedisError)
  assert.throws(() => parse("*-5\r\n"), RedisError)
})

const servers = []
after(() => servers.forEach((server) => server.close()))

// A server that hands each chunk it receives to `respond`, which writes back.
function fakeRedis(respond) {
  const received = []
  const server = createServer((socket) => {
    socket.on("data", (chunk) => {
      received.push(chunk.toString("latin1"))
      respond(socket, chunk.toString("latin1"), received.length)
    })
  })
  servers.push(server)
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () =>
      done({
        url: (auth = "", path = "") =>
          `redis://${auth}127.0.0.1:${server.address().port}${path}`,
        received,
      }),
    ),
  )
}

test("authenticates and selects the database before sending a command", async () => {
  const redis = await fakeRedis((socket, text) =>
    socket.write(text.includes("GET") ? "$1\r\nv\r\n" : "+OK\r\n"),
  )
  assert.equal(
    await redisCommand(redis.url(":s%40cret@", "/3"), "GET", "k"),
    "v",
  )
  assert.equal(redis.received.length, 3, "one write per command")
  assert.match(redis.received[0], /AUTH\r\n\$6\r\ns@cret\r\n/)
  assert.match(redis.received[1], /SELECT\r\n\$1\r\n3\r\n/)
  assert.match(redis.received[2], /GET/)
})

test("a refused AUTH sends nothing else", async () => {
  const redis = await fakeRedis((socket) =>
    socket.write("-WRONGPASS invalid password\r\n"),
  )
  await assert.rejects(
    redisCommand(redis.url(":bad@"), "UNLINK", "k"),
    /AUTH failed: WRONGPASS/,
  )
  await new Promise((done) => setTimeout(done, 100))
  assert.equal(redis.received.length, 1)
  assert.doesNotMatch(redis.received.join(""), /UNLINK/)
})

test("an error reply rejects and names the command", async () => {
  const redis = await fakeRedis((socket) => socket.write("-WRONGTYPE bad\r\n"))
  await assert.rejects(
    redisCommand(redis.url(), "GET", "k"),
    /GET failed: WRONGTYPE bad/,
  )
})

test("a connection closed before the reply rejects", async () => {
  const redis = await fakeRedis((socket) => socket.end("$5\r\nab"))
  await assert.rejects(
    redisCommand(redis.url(), "GET", "k"),
    /closed the connection/,
  )
})

test("a server that does not speak RESP rejects instead of crashing", async () => {
  const redis = await fakeRedis((socket) =>
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"),
  )
  await assert.rejects(redisCommand(redis.url(), "PING"), RedisError)
})

test("only redis:// URLs are accepted", async () => {
  await assert.rejects(
    redisCommand("rediss://127.0.0.1:6379", "PING"),
    /Only redis:\/\/ URLs are supported/,
  )
})

test("scans every page on one connection and keeps raw keys", async () => {
  let connections = 0
  const server = createServer((socket) => {
    connections++
    socket.on("data", (chunk) => {
      const page = chunk.toString("latin1").includes("$1\r\n0\r\n")
        ? Buffer.concat([
            Buffer.from("*2\r\n$1\r\n7\r\n*1\r\n$3\r\na"),
            Buffer.from([0xff]),
            Buffer.from("b\r\n"),
          ])
        : Buffer.from("*2\r\n$1\r\n0\r\n*1\r\n$1\r\nc\r\n")
      socket.write(page)
    })
  })
  servers.push(server)
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  const url = `redis://127.0.0.1:${server.address().port}`
  const keys = await scanKeys(url, "*", true)
  assert.deepEqual(keys, [
    Buffer.concat([Buffer.from("a"), Buffer.from([0xff]), Buffer.from("b")]),
    Buffer.from("c"),
  ])
  assert.equal(connections, 1)
})
