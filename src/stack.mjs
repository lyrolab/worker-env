// The shared stack: the containers every env of the host uses. Its definition is
// the compose file at `stack.ref` (the default branch), checked out once per user
// outside every worker checkout, so a branch's compose edits reach other envs
// only once merged, and deleting a worktree never breaks a bind mount.
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"
import { dirname, join } from "node:path"
import { capture, isAlive, sleep } from "./process.mjs"
import { cacheDir } from "./verify.mjs"

export class StackError extends Error {}

const git = (cwd, args) => capture("git", ["-C", cwd, ...args])

export const stackDir = (project, env = process.env) =>
  join(cacheDir(env), "stacks", project)

const realpath = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

// One `worker up` at a time per stack: two checkouts must never move the stack
// checkout or run compose against it at once.
export async function withStackLock(lock, run, timeoutMs = 15 * 60_000) {
  mkdirSync(dirname(lock), { recursive: true })
  const owner = join(lock, "owner")
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      mkdirSync(lock)
      writeFileSync(owner, String(process.pid))
      break
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      let pid
      try {
        pid = Number(readFileSync(owner, "utf8"))
      } catch {}
      const fresh =
        Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0) <
        10_000
      if (pid ? !isAlive(pid) : !fresh) {
        rmSync(lock, { recursive: true, force: true })
        continue
      }
      if (Date.now() > deadline)
        throw new StackError(
          `Timed out waiting for ${lock} (held by pid ${pid})`,
        )
      await sleep(500)
    }
  }
  try {
    return await run()
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

export function resolveRef(root, ref, log = console.log) {
  const remotes = git(root, ["remote"]).stdout.split("\n").filter(Boolean)
  const remote = remotes.find((name) => ref.startsWith(`${name}/`))
  if (remote) {
    const fetched = git(root, [
      "fetch",
      "--quiet",
      remote,
      ref.slice(remote.length + 1),
    ])
    if (!fetched.ok)
      log(`Could not fetch ${ref}, using the local copy: ${fetched.stderr}`)
  }
  const sha = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
  if (!sha.ok)
    throw new StackError(`stack.ref ${ref} is not a commit of ${root}`)
  return sha.stdout
}

export function syncCheckout(root, dir, sha) {
  const top = git(dir, ["rev-parse", "--show-toplevel"])
  if (!top.ok || top.stdout !== realpath(dir)) {
    rmSync(dir, { recursive: true, force: true })
    git(root, ["worktree", "prune"])
    const added = git(root, [
      "worktree",
      "add",
      "--detach",
      "--force",
      dir,
      sha,
    ])
    if (!added.ok)
      throw new StackError(
        `Could not check out the stack in ${dir}: ${added.stderr}`,
      )
    return
  }
  if (git(dir, ["rev-parse", "HEAD"]).stdout === sha) return
  const moved = git(dir, ["checkout", "--detach", "--force", sha])
  if (!moved.ok)
    throw new StackError(
      `Could not move the stack in ${dir} to ${sha}: ${moved.stderr}`,
    )
}

function compose(dir, { project, compose: file }, args) {
  return capture(
    "docker",
    ["compose", "-p", project, "-f", join(dir, file), ...args],
    { cwd: dir },
  )
}

function composeUp(dir, stack, args) {
  const result = compose(dir, stack, [
    "up",
    "--detach",
    "--wait",
    "--wait-timeout",
    "600",
    ...args,
  ])
  if (!result.ok)
    throw new StackError(
      `docker compose up failed for the shared stack:\n${result.stderr}`,
    )
}

export const portOpen = (port, host = "127.0.0.1", timeoutMs = 1000) =>
  new Promise((done) => {
    const socket = connect({ host, port })
    const end = (open) => {
      socket.destroy()
      done(open)
    }
    socket.setTimeout(timeoutMs, () => end(false))
    socket.once("connect", () => end(true))
    socket.once("error", () => end(false))
  })

const ANY_ADDRESS = ["", "0.0.0.0", "::"]

function definitions(dir, stack) {
  const result = compose(dir, stack, ["config", "--format", "json"])
  if (!result.ok)
    throw new StackError(
      `Invalid ${stack.compose} at ${stack.ref}:\n${result.stderr}`,
    )
  return JSON.parse(result.stdout).services ?? {}
}

const containers = (stack, service, filters = []) =>
  capture("docker", [
    "ps",
    "--all",
    "--filter",
    `label=com.docker.compose.project=${stack.project}`,
    "--filter",
    `label=com.docker.compose.service=${service}`,
    ...filters.flatMap((filter) => ["--filter", filter]),
    "--format",
    '{{.Label "com.docker.compose.config-hash"}}',
  ]).stdout

// A service is up when every port it publishes accepts connections, whichever
// Docker daemon or user runs it: on a host where each user has a rootless
// daemon, the stack may run in another user's daemon. A service that publishes
// no port (a one-shot that creates a bucket, a worker) follows its
// dependencies: it starts with them. Without dependencies, it is up when this
// daemon runs it.
export async function servicesDown(dir, stack) {
  const services = definitions(dir, stack)
  const down = new Set()
  const portless = []
  for (const [service, definition] of Object.entries(services)) {
    const ports = (definition.ports ?? [])
      .filter(({ published }) => /^\d+$/.test(published ?? ""))
      .map(({ published, host_ip: hostIp }) => ({
        port: Number(published),
        host: ANY_ADDRESS.includes(hostIp ?? "") ? "127.0.0.1" : hostIp,
      }))
    if (!ports.length) {
      portless.push(service)
      continue
    }
    const open = await Promise.all(
      ports.map(({ port, host }) => portOpen(port, host)),
    )
    if (!open.every(Boolean)) down.add(service)
  }
  for (let grew = true; grew;) {
    grew = false
    for (const service of portless) {
      if (down.has(service)) continue
      const needs = Object.keys(services[service].depends_on ?? {})
      const starts = needs.length
        ? needs.some((need) => down.has(need))
        : containers(stack, service, ["status=running"]) === ""
      if (starts) {
        down.add(service)
        grew = true
      }
    }
  }
  return Object.keys(services).filter((service) => down.has(service))
}

// Services this daemon runs from another definition than the one at the stack ref.
export function driftedServices(dir, stack) {
  const hashes = compose(dir, stack, ["config", "--hash", "*"])
  if (!hashes.ok)
    throw new StackError(
      `Invalid ${stack.compose} at ${stack.ref}:\n${hashes.stderr}`,
    )
  return hashes.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" "))
    .filter(([service, hash]) => {
      const current = containers(stack, service, ["status=running"])
      return current !== "" && current !== hash
    })
    .map(([service]) => service)
}

// Starts the services nobody serves. A running container built from another
// definition is only reported: recreating it would lose whatever it keeps
// outside a volume (a Keycloak realm configured at runtime) for every env.
export async function ensureStack({
  root,
  stack,
  log = console.log,
  env = process.env,
}) {
  const dir = stackDir(stack.project, env)
  return withStackLock(`${dir}.lock`, async () => {
    const sha = resolveRef(root, stack.ref, log)
    syncCheckout(root, dir, sha)
    const down = await servicesDown(dir, stack)
    if (down.length) {
      log(
        `Starting shared ${down.join(", ")} from ${stack.ref} (${sha.slice(0, 9)})`,
      )
      try {
        composeUp(dir, stack, ["--no-recreate", ...down])
      } catch (error) {
        // Another user may have started the same services meanwhile.
        if ((await servicesDown(dir, stack)).length) throw error
      }
    }
    const drifted = driftedServices(dir, stack)
    if (drifted.length)
      log(
        `Shared ${drifted.join(", ")} run from another definition than ${stack.ref}; worker-env never recreates shared containers.`,
      )
  })
}
