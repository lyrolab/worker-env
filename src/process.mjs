import { execFile, spawn, spawnSync } from "node:child_process"
import { randomInt } from "node:crypto"
import { closeSync, openSync, readlinkSync } from "node:fs"
import { connect, createServer } from "node:net"

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

export function capture(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options })
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? result.error?.message ?? "").trim(),
  }
}

// `capture` for a process that has others to answer meanwhile. The command is
// killed after `timeoutMs`.
export const captureWithin = (timeoutMs, command, args) =>
  new Promise((done) =>
    execFile(
      command,
      args,
      { timeout: timeoutMs, killSignal: "SIGKILL" },
      (error, stdout, stderr) =>
        done({
          ok: !error,
          code: error?.code,
          timedOut: Boolean(error?.killed),
          stdout: stdout.trim(),
          stderr: stderr.trim() || (error?.message ?? ""),
        }),
    ),
  )

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

export const commandLine = (pid) =>
  capture("ps", ["-ww", "-o", "command=", "-p", String(pid)]).stdout

function workingDirectory(pid) {
  if (process.platform === "linux") {
    try {
      return readlinkSync(`/proc/${pid}/cwd`)
    } catch {
      return ""
    }
  }
  const lsof = capture("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"])
  const line = lsof.stdout.split("\n").find((field) => field.startsWith("n"))
  return line?.slice(1) ?? ""
}

// A recorded process group may be gone and its id reused, so a group is only
// signalled while its leader still runs from inside the checkout that recorded it.
export function leadsGroupIn(pgid, root) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false
  const group = capture("ps", ["-o", "pgid=", "-p", String(pgid)])
  if (!group.ok || Number(group.stdout) !== pgid) return false
  const cwd = workingDirectory(pgid)
  return cwd === root || cwd.startsWith(`${root}/`)
}

const listening = (port) =>
  new Promise((done, reject) => {
    const server = createServer((client) => client.destroy())
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => done(server))
  })

// Whether something serves `port`, a server too busy to answer in time included.
// It reads what the server says and lets it close: a reset could crash it.
const answers = (port, host) =>
  new Promise((done) => {
    const socket = connect({ port, host, timeout: 1000 })
    socket.resume()
    socket.once("connect", () => {
      socket.unref()
      socket.end()
      done(true)
    })
    socket.once("timeout", () => {
      socket.destroy()
      done(true)
    })
    socket.once("error", () => done(false))
  })

// Listens on `port` unless something has it. Listening alone does not tell on
// macOS, where 127.0.0.1 can be taken from a server on every address.
async function claimed(port) {
  for (const host of ["127.0.0.1", "::1"])
    if (await answers(port, host)) return undefined
  return listening(port).catch(() => undefined)
}

const closed = (server) => new Promise((done) => server.close(done))

// Below the ports systems hand out on their own: from 32768 on Linux, 49152 on
// macOS.
const PRIVATE_PORTS = { from: 20_000, to: 24_000 }

// A port for a server that is yet to listen on it. Nothing takes it until
// `release`, and nothing that asks the system for any port gets it after. The
// next port stays taken while this process lives, so other supervisors skip the
// pair between `release` and the moment the server listens.
export async function heldPort({ from, to } = PRIVATE_PORTS) {
  const pairs = Math.floor((to - from) / 2)
  const first = randomInt(pairs)
  for (let index = 0; index < pairs; index++) {
    const port = from + 2 * ((first + index) % pairs)
    const guard = await claimed(port + 1)
    if (!guard) continue
    const held = await claimed(port)
    if (held) {
      guard.unref()
      return { port, release: () => closed(held) }
    }
    await closed(guard)
  }
  throw new Error(`No free port between ${from} and ${to}`)
}

export async function freePort() {
  const { port, release } = await heldPort()
  await release()
  return port
}

const groupAlive = (pgid) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal)
  } catch {}
}

export async function killGroups(groups, timeoutMs = 15_000) {
  const targets = groups.filter((pgid) => Number.isInteger(pgid) && pgid > 1)
  for (const pgid of targets) signalGroup(pgid, "SIGTERM")
  const deadline = Date.now() + timeoutMs
  while (targets.some(groupAlive) && Date.now() < deadline) await sleep(100)
  for (const pgid of targets.filter(groupAlive)) signalGroup(pgid, "SIGKILL")
}

// Every child leads a process group of its own, so teardown signals everything it
// started. Tools that move their children to another group (pnpm scripts do)
// escape that signal.
export function spawnLogged({
  command,
  args = [],
  shell = false,
  cwd,
  env,
  logFile,
}) {
  const log = openSync(logFile, "a")
  try {
    return spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      detached: true,
      shell,
      stdio: ["ignore", log, log],
    })
  } finally {
    closeSync(log)
  }
}

export function runStep({ label, ...options }) {
  return new Promise((done, reject) => {
    const child = spawnLogged(options)
    options.onSpawn?.(child)
    child.once("error", reject)
    child.once("close", (code, signal) => {
      if (code === 0) done()
      else
        reject(
          new Error(
            `${label} failed (${signal ?? code}); see ${options.logFile}`,
          ),
        )
    })
  })
}

export async function waitForHttp(url, { timeoutMs, isAlive: alive }) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (alive && !alive()) return false
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) })
      await response.body?.cancel()
      if (response.status < 500) return true
    } catch {}
    await sleep(250)
  }
  return false
}
