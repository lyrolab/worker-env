import assert from "node:assert/strict"
import { createServer } from "node:net"
import { after, test } from "node:test"
import { RedisError, parseReply, redisCommands } from "../src/redis.mjs"

const parse = (text) => parseReply(Buffer.from(text))?.value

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

test("waits for a reply to arrive whole", () => {
  assert.equal(parseReply(Buffer.from("$5\r\nab")), undefined)
  assert.equal(parseReply(Buffer.from("*2\r\n$1\r\na\r\n")), undefined)
  assert.equal(parseReply(Buffer.from("+OK")), undefined)
})

const servers = []
after(() => servers.forEach((server) => server.close()))

// A server that answers each command with the next canned reply.
function fakeRedis(replies) {
  const received = []
  const server = createServer((socket) => {
    socket.on("data", (chunk) => {
      received.push(chunk.toString())
      const count = chunk
        .toString()
        .split("\r\n")
        .filter((l) => l.startsWith("*")).length
      socket.write(replies.splice(0, count).join(""))
    })
  })
  servers.push(server)
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () =>
      done({
        url: (path = "") => `redis://${path}127.0.0.1:${server.address().port}`,
        received,
      }),
    ),
  )
}

test("authenticates and selects the database of the URL before the commands", async () => {
  const redis = await fakeRedis(["+OK\r\n", "+OK\r\n", "$1\r\nv\r\n"])
  const url = `${redis.url(":s%40cret@")}/3`
  assert.deepEqual(await redisCommands(url, [["GET", "k"]]), ["v"])
  const sent = redis.received.join("")
  assert.match(sent, /AUTH\r\n\$6\r\ns@cret\r\n/)
  assert.match(sent, /SELECT\r\n\$1\r\n3\r\n/)
})

test("an error reply rejects and names the command", async () => {
  const redis = await fakeRedis(["-WRONGTYPE bad\r\n"])
  await assert.rejects(
    redisCommands(redis.url(), [["GET", "k"]]),
    /GET failed: WRONGTYPE bad/,
  )
})
