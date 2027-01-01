import { connect, createServer } from "node:net"

// Listens on `port`, or on another free one when something else took it.
const listen = (server, port) =>
  new Promise((done, reject) => {
    const attempt = (wanted) => {
      const failed = (error) =>
        wanted && error.code === "EADDRINUSE" ? attempt(0) : reject(error)
      server.once("error", failed)
      server.listen(wanted, "127.0.0.1", () => {
        server.off("error", failed)
        done(server.address().port)
      })
    }
    attempt(port)
  })

// Reserves a port nothing serves for now: it closes every connection.
export const holdPort = (port = 0) =>
  listen(
    createServer((client) => client.destroy()),
    port,
  )

// Fronts a service port with a plain TCP relay, so the supervisor sees every
// connection the browser or an agent opens, WebSockets included, without
// parsing what goes through. `onChange` receives the open connection count.
export async function passThrough(targetPort, onChange, port = 0) {
  const clients = new Set()
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect({
      host: "127.0.0.1",
      port: targetPort,
      allowHalfOpen: true,
    })
    clients.add(client)
    onChange(clients.size)
    client.once("close", () => {
      clients.delete(client)
      upstream.destroy()
      onChange(clients.size)
    })
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => client.destroy())
    client.pipe(upstream)
    upstream.pipe(client)
  })
  return {
    port: await listen(server, port),
    connections: () => clients.size,
    close: () => server.close(),
  }
}
