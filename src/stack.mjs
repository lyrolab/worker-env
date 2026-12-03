// The shared stack: the containers every env of the host uses. Its definition is
// the compose file at `stack.ref` (a branch of a remote), cloned once per user
// outside every worker checkout, so a branch's compose edits reach other envs
// only once merged, and deleting a checkout never breaks a bind mount.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"
import { dirname, join } from "node:path"
import { capture } from "./process.mjs"
import { VerifyError, acquire, cacheDir } from "./verify.mjs"

export class StackError extends Error {}

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
}
const git = (cwd, args) =>
  capture("git", ["-C", cwd, ...args], { env: GIT_ENV, stdio: "pipe" })

export const stackDir = (project, env = process.env) =>
  join(cacheDir(env), "stacks", project)

// Who serves each service, shared by every user of the host: when a service is
// down, its data lives in the daemon that last ran it.
export const ownersFile = (project, env = process.env) =>
  join(
    env.WORKER_ENV_STACK_OWNERS_DIR ?? "/var/tmp/worker-env/stacks",
    `${project}.json`,
  )

// One `worker up` at a time per stack, through the kernel lock `worker verify`
// uses, so a dead holder never leaves a stale lock behind.
export async function withStackLock(lock, run, waitSeconds = 30 * 60) {
  mkdirSync(dirname(lock), { recursive: true })
  let held
  try {
    held = await acquire([lock], waitSeconds)
  } catch (error) {
    if (error instanceof VerifyError) throw new StackError(error.message)
    throw error
  }
  if (!held)
    throw new StackError(`Timed out after ${waitSeconds}s waiting for ${lock}`)
  try {
    return await run()
  } finally {
    await held.release()
  }
}

// `git@host:org/repo.git`, `ssh://git@host/org/repo` and
// `https://host/org/repo` name the same repository.
export function remoteKey(url) {
  const text = url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(text)
  if (scp) return `${scp[1]}/${scp[2]}`.toLowerCase()
  if (!URL.canParse(text)) return text
  const parsed = new URL(text)
  return parsed.protocol === "file:"
    ? parsed.pathname
    : `${parsed.hostname}${parsed.pathname}`.toLowerCase()
}

function remoteBranch(root, ref) {
  const remotes = git(root, ["remote"]).stdout.split("\n").filter(Boolean)
  const remote = remotes.find((name) => ref.startsWith(`${name}/`))
  if (!remote)
    throw new StackError(
      `stack.ref ${ref} must name a branch of a remote of ${root}, such as origin/main`,
    )
  const url = git(root, ["remote", "get-url", remote])
  if (!url.ok)
    throw new StackError(`No URL for remote ${remote}: ${url.stderr}`)
  return { url: url.stdout, branch: ref.slice(remote.length + 1) }
}

// The stack checkout is a clone of its own: it never depends on the checkout
// that created it, and it is never deleted, since running containers may
// bind-mount its files.
export function syncStack(root, dir, ref, log = console.log) {
  const { url, branch } = remoteBranch(root, ref)
  const fresh = !existsSync(join(dir, ".git"))
  if (fresh) {
    if (existsSync(dir) && readdirSync(dir).length)
      throw new StackError(
        `${dir} is not a git clone; move it away so worker-env can clone the stack there`,
      )
    mkdirSync(dirname(dir), { recursive: true })
    const cloned = capture(
      "git",
      ["clone", "--quiet", "--no-checkout", url, dir],
      { env: GIT_ENV, stdio: "pipe" },
    )
    if (!cloned.ok)
      throw new StackError(
        `Could not clone ${url} into ${dir}: ${cloned.stderr}`,
      )
  } else {
    const current = git(dir, ["remote", "get-url", "origin"]).stdout
    if (remoteKey(current) !== remoteKey(url))
      throw new StackError(
        `${dir} is a clone of ${current}, not ${url}; give this stack another stack.project`,
      )
  }
  const tracking = `refs/remotes/origin/${branch}`
  const fetched = git(dir, [
    "fetch",
    "--quiet",
    "origin",
    `+refs/heads/${branch}:${tracking}`,
  ])
  if (!fetched.ok)
    log(
      `Could not fetch ${ref}, using the last fetched copy: ${fetched.stderr}`,
    )
  const sha = git(dir, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${tracking}^{commit}`,
  ])
  if (!sha.ok) throw new StackError(`${ref} is not a branch of ${url}`)
  if (fresh || git(dir, ["rev-parse", "HEAD"]).stdout !== sha.stdout) {
    const moved = git(dir, [
      "checkout",
      "--quiet",
      "--detach",
      "--force",
      sha.stdout,
    ])
    if (!moved.ok)
      throw new StackError(
        `Could not move the stack in ${dir} to ${sha.stdout}: ${moved.stderr}`,
      )
  }
  return sha.stdout
}

function compose(dir, { project, compose: file }, args) {
  return capture(
    "docker",
    ["compose", "-p", project, "-f", join(dir, file), ...args],
    { cwd: dir },
  )
}

// `--wait` fails on a one-shot that exits, so services without ports start
// without it, after the others are healthy.
function composeUp(dir, stack, services, portless) {
  const groups = [
    [
      services.filter((service) => !portless.includes(service)),
      ["--wait", "--wait-timeout", "600"],
    ],
    [services.filter((service) => portless.includes(service)), []],
  ]
  for (const [names, wait] of groups) {
    if (!names.length) continue
    const result = compose(dir, stack, [
      "up",
      "--detach",
      "--no-recreate",
      "--no-deps",
      ...wait,
      ...names,
    ])
    if (!result.ok)
      throw new StackError(
        `docker compose up failed for the shared stack:\n${result.stderr}`,
      )
  }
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

// The users whose sockets listen on `port`, from the kernel's socket tables:
// readable by everyone on Linux, while other users' processes may not be.
export function listenerUids(
  port,
  tables = ["/proc/net/tcp", "/proc/net/tcp6"],
) {
  const uids = new Set()
  for (const table of tables) {
    let text
    try {
      text = readFileSync(table, "utf8")
    } catch {
      continue
    }
    for (const line of text.split("\n").slice(1)) {
      const columns = line.trim().split(/\s+/)
      if (columns.length < 8 || columns[3] !== "0A") continue
      if (parseInt(columns[1].split(":")[1], 16) === port)
        uids.add(Number(columns[7]))
    }
  }
  return [...uids]
}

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
  ])
    .stdout.split("\n")
    .filter(Boolean)

// A service is up when every port it publishes accepts connections, whichever
// Docker daemon or user runs it: on a host where each user has a rootless
// daemon, the stack may run in another user's daemon. A service that publishes
// no port (a one-shot that creates a bucket, a worker) follows its
// dependencies: it starts with them. Without dependencies, it is up when this
// daemon runs it. `served` names the user listening for each service that is up.
export async function inspectStack(dir, stack) {
  const services = definitions(dir, stack)
  const down = new Set()
  const served = {}
  const portless = []
  for (const [service, definition] of Object.entries(services)) {
    const ports = (definition.ports ?? []).flatMap(
      ({ published, host_ip: hostIp }) => {
        const range = /^(\d+)(?:-(\d+))?$/.exec(published ?? "")
        if (!range) return []
        const host = ANY_ADDRESS.includes(hostIp ?? "") ? "127.0.0.1" : hostIp
        const first = Number(range[1])
        const last = Number(range[2] ?? range[1])
        return Array.from({ length: last - first + 1 }, (_, index) => ({
          port: first + index,
          host,
        }))
      },
    )
    if (!ports.length) {
      portless.push(service)
      continue
    }
    const open = await Promise.all(
      ports.map(({ port, host }) => portOpen(port, host)),
    )
    if (!open.every(Boolean)) {
      down.add(service)
      continue
    }
    // A container of this daemon is this user's, whoever listens: a rootful
    // daemon's proxy listens as root.
    if (containers(stack, service, ["status=running"]).length) {
      served[service] = process.getuid?.()
      continue
    }
    const uids = [...new Set(ports.flatMap(({ port }) => listenerUids(port)))]
    if (uids.length === 1) served[service] = uids[0]
  }
  for (let grew = true; grew;) {
    grew = false
    for (const service of portless) {
      if (down.has(service)) continue
      const needs = Object.keys(services[service].depends_on ?? {})
      const starts = needs.length
        ? needs.some((need) => down.has(need))
        : !containers(stack, service, ["status=running"]).length
      if (starts) {
        down.add(service)
        grew = true
      }
    }
  }
  return {
    down: Object.keys(services).filter((service) => down.has(service)),
    served,
    portless,
  }
}

export const servicesDown = async (dir, stack) =>
  (await inspectStack(dir, stack)).down

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return {}
  }
}

// Best effort: the file lives in a directory every user may write to.
export function recordOwners(file, served) {
  if (!Object.keys(served).length) return
  try {
    const owners = readJson(file)
    if (
      Object.entries(served).every(([service, uid]) => owners[service] === uid)
    )
      return
    // Only directories created here become writable by everyone, never an
    // existing one such as a home directory.
    const parent = dirname(file)
    const created = mkdirSync(parent, { recursive: true })
    if (created)
      for (let dir = parent; ; dir = dirname(dir)) {
        try {
          chmodSync(dir, 0o1777)
        } catch {}
        if (dir === created) break
      }
    writeFileSync(file, `${JSON.stringify({ ...owners, ...served })}\n`)
    try {
      chmodSync(file, 0o666)
    } catch {}
  } catch {}
}

// Down services whose data lives in another user's daemon: they last ran
// there and this daemon has no container of its own for them.
export const elsewhere = ({ down, owners, me, hasContainer }) =>
  down.filter(
    (service) =>
      owners[service] !== undefined &&
      owners[service] !== me &&
      !hasContainer(service),
  )

// A container left in `created` by a start that lost a race for the port never
// held data, so it does not make this daemon the service's home.
const ran = (stack, service) =>
  containers(stack, service, [
    "status=running",
    "status=exited",
    "status=paused",
    "status=restarting",
  ]).length > 0

const userName = (uid) =>
  capture("getent", ["passwd", String(uid)]).stdout.split(":")[0] ||
  `uid ${uid}`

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
    .filter(([service, hash]) =>
      containers(stack, service, ["status=running"]).some(
        (current) => current !== hash,
      ),
    )
    .map(([service]) => service)
}

// Starts the services nobody serves, in this user's daemon. It never starts a
// copy of a service whose data lives in another user's daemon, and never
// recreates a running container: either would lose data for every env.
export async function ensureStack({
  root,
  stack,
  log = console.log,
  env = process.env,
}) {
  const dir = stackDir(stack.project, env)
  const owners = ownersFile(stack.project, env)
  return withStackLock(`${dir}.lock`, async () => {
    const sha = syncStack(root, dir, stack.ref, log)
    const { down, served, portless } = await inspectStack(dir, stack)
    recordOwners(owners, served)
    if (down.length) {
      const me = process.getuid?.()
      const away = elsewhere({
        down,
        owners: readJson(owners),
        me,
        hasContainer: (service) => ran(stack, service),
      })
      if (away.length && env.WORKER_ENV_STACK_TAKEOVER !== "1") {
        const users = [...new Set(away.map((s) => readJson(owners)[s]))]
          .map(userName)
          .join(", ")
        throw new StackError(
          `Shared ${away.join(", ")} of ${stack.project} are down. They last ran in the Docker daemon of ${users}, which holds their data and which you cannot reach. Ask ${users} to run \`worker up\`, or set WORKER_ENV_STACK_TAKEOVER=1 to start new, empty ones in your own daemon.`,
        )
      }
      log(
        `Starting shared ${down.join(", ")} from ${stack.ref} (${sha.slice(0, 9)})`,
      )
      try {
        composeUp(dir, stack, down, portless)
      } catch (error) {
        const again = await inspectStack(dir, stack)
        const takenElsewhere = down.every(
          (service) =>
            !again.down.includes(service) &&
            (portless.includes(service) ||
              (again.served[service] !== undefined &&
                again.served[service] !== me)),
        )
        if (!takenElsewhere) throw error
        log(`Another user started ${down.join(", ")} meanwhile`)
      }
      recordOwners(owners, (await inspectStack(dir, stack)).served)
    }
    const drifted = driftedServices(dir, stack)
    if (drifted.length)
      log(
        `Shared ${drifted.join(", ")} run from another definition than ${stack.ref}; worker-env never recreates shared containers.`,
      )
  })
}
