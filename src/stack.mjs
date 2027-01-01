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
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { randomBytes } from "node:crypto"
import { connect } from "node:net"
import { dirname, join } from "node:path"
import { capture, sleep } from "./process.mjs"
import { VerifyError, acquire, cacheDir } from "./verify.mjs"

export class StackError extends Error {}

const gitEnv = () => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
})
const git = (cwd, args) =>
  capture("git", ["-C", cwd, ...args], { env: gitEnv(), stdio: "pipe" })

export const stackDir = (project, env = process.env) =>
  join(cacheDir(env), "stacks", project)

// Who serves each service, shared by every user of the host: when a service is
// down, its data lives in the daemon that last ran it.
export const ownersDir = (project, env = process.env) =>
  join(env.WORKER_ENV_STACK_OWNERS_DIR ?? "/var/tmp/worker-env/stacks", project)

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
// `https://host/org/repo` name the same repository; another port or another
// path case is another repository.
export function remoteKey(url) {
  const text = url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(text)
  if (scp) return `${scp[1].toLowerCase()}/${scp[2].replace(/^\/+/, "")}`
  if (!URL.canParse(text)) return text
  const parsed = new URL(text)
  if (parsed.protocol === "file:") return parsed.pathname
  const port = parsed.port ? `:${parsed.port}` : ""
  return `${parsed.hostname.toLowerCase()}${port}/${parsed.pathname.replace(/^\/+/, "")}`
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
  if (!fresh && !statSync(join(dir, ".git")).isDirectory())
    throw new StackError(
      `${dir} is a linked git worktree, not a clone of its own; move it away so worker-env can clone the stack there`,
    )
  if (fresh) {
    if (existsSync(dir) && readdirSync(dir).length)
      throw new StackError(
        `${dir} is not a git clone; move it away so worker-env can clone the stack there`,
      )
    mkdirSync(dirname(dir), { recursive: true })
    const cloned = capture(
      "git",
      ["clone", "--quiet", "--no-checkout", url, dir],
      { env: gitEnv(), stdio: "pipe" },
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

function compose(dir, { project, compose: file }, args, timeout) {
  return capture(
    "docker",
    ["compose", "-p", project, "-f", join(dir, file), ...args],
    { cwd: dir, timeout },
  )
}

const dependsOn = (definition) => definition.depends_on ?? {}

// Dependencies first; `names` only, since `--no-deps` starts nothing else.
function startOrder(definitions, names) {
  const ordered = []
  const visit = (name, path = []) => {
    if (ordered.includes(name) || path.includes(name)) return
    for (const need of Object.keys(dependsOn(definitions[name])))
      if (names.includes(need)) visit(need, [...path, name])
    ordered.push(name)
  }
  for (const name of names) visit(name)
  return ordered
}

// One service at a time, in dependency order, honoring the conditions its
// dependents wait for. A service whose containers exist keeps their count, so
// a repair never scales running replicas down. `--wait` fails on a one-shot
// that exits, so a one-shot runs without it, then is waited for when a
// dependent needs it to complete.
// `docker compose wait` loses a container that already exited on some Compose
// versions, so the exit codes are read from Docker itself.
async function waitForExit(stack, name, timeoutMs = 600_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const states = capture("docker", [
      "ps",
      "--all",
      "--filter",
      `label=com.docker.compose.project=${stack.project}`,
      "--filter",
      `label=com.docker.compose.service=${name}`,
      "--filter",
      "label=com.docker.compose.oneoff=False",
      "--format",
      "{{.State}} {{.Status}}",
    ])
      .stdout.split("\n")
      .filter(Boolean)
    if (states.length && states.every((state) => state.startsWith("exited"))) {
      const failed = states.find((state) => !/\(0\)/.test(state))
      if (failed)
        throw new StackError(`Shared ${name} did not complete: ${failed}`)
      return
    }
    if (Date.now() > deadline)
      throw new StackError(`Shared ${name} did not complete in ${timeoutMs} ms`)
    await sleep(250)
  }
}

async function startServices(
  dir,
  stack,
  definitions,
  names,
  portless,
  started,
) {
  const conditions = (name) =>
    names.map((other) => dependsOn(definitions[other])[name]?.condition)
  for (const name of startOrder(definitions, names)) {
    const needed = conditions(name)
    const completes = needed.includes("service_completed_successfully")
    const waits =
      !completes &&
      (!portless.includes(name) ||
        definitions[name].healthcheck !== undefined ||
        needed.includes("service_healthy"))
    const existing = containers(stack, name).length
    const replicas = definitions[name].deploy?.replicas ?? 1
    const result = compose(dir, stack, [
      "up",
      "--detach",
      "--no-recreate",
      "--no-deps",
      ...(waits ? ["--wait", "--wait-timeout", "600"] : []),
      ...(existing
        ? ["--scale", `${name}=${Math.max(existing, replicas)}`]
        : []),
      name,
    ])
    if (!result.ok)
      throw new StackError(
        `docker compose up ${name} failed for the shared stack:\n${result.stderr}`,
      )
    if (completes) await waitForExit(stack, name)
    started(name)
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
    "--filter",
    "label=com.docker.compose.oneoff=False",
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
    const unhealthy =
      containers(stack, service, ["status=running", "health=unhealthy"])
        .length > 0 ||
      containers(stack, service, ["status=running", "health=starting"]).length >
        0
    if (!open.every(Boolean) || unhealthy) {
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
  // A one-shot that a down service needs to complete runs again unless it
  // already exited 0 here: a retry never skips a failed initializer.
  const completed = (service) =>
    containers(stack, service, ["status=exited", "exited=0"]).length > 0
  const unhealthyHere = (service) =>
    containers(stack, service, ["status=running", "health=unhealthy"]).length >
    0
  for (let grew = true; grew;) {
    grew = false
    for (const service of Object.keys(services)) {
      if (down.has(service)) continue
      const neededToComplete = [...down].some(
        (other) =>
          dependsOn(services[other])[service]?.condition ===
          "service_completed_successfully",
      )
      let starts = neededToComplete && !completed(service)
      if (!starts && portless.includes(service)) {
        const needs = Object.keys(dependsOn(services[service]))
        starts = needs.length
          ? needs.some((need) => down.has(need))
          : (!containers(stack, service, ["status=running"]).length &&
              !completed(service)) ||
            unhealthyHere(service)
      }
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
    definitions: services,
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

// Every user writes only its own record, `<uid>.json`, so no user ever writes
// a file another one owns (which `fs.protected_regular` forbids in a shared
// directory). The latest observation of a service wins.
export function readOwners(dir) {
  let files = []
  try {
    files = readdirSync(dir).filter((file) => /^\d+\.json$/.test(file))
  } catch {}
  const latest = {}
  for (const file of files) {
    const record = readJson(join(dir, file))
    if (typeof record !== "object" || record === null) continue
    for (const [service, seen] of Object.entries(record))
      if (
        Number.isInteger(seen?.uid) &&
        typeof seen.at === "string" &&
        (!latest[service] || seen.at > latest[service].at)
      )
        latest[service] = seen
  }
  return Object.fromEntries(
    Object.entries(latest).map(([service, { uid }]) => [service, uid]),
  )
}

export function recordOwners(dir, served, log = console.log) {
  if (!Object.keys(served).length) return
  const me = process.getuid?.() ?? 0
  const file = join(dir, `${me}.json`)
  const at = new Date().toISOString()
  try {
    // Only directories created here become writable by everyone, never an
    // existing one such as a home directory.
    const created = mkdirSync(dir, { recursive: true })
    if (created)
      for (let current = dir; ; current = dirname(current)) {
        chmodSync(current, 0o1777)
        if (current === created) break
      }
    const existing = readJson(file)
    const record =
      typeof existing === "object" && existing !== null ? existing : {}
    for (const [service, uid] of Object.entries(served))
      record[service] = { uid, at }
    // Every user must read it whatever the umask, or another user would see
    // no owner and start an empty copy.
    // A fresh name opened exclusively: a link another user planted is never
    // followed.
    const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { flag: "wx" })
    chmodSync(temporary, 0o644)
    renameSync(temporary, file)
  } catch (error) {
    log(
      `Could not record who serves the shared stack in ${dir}: ${error.message}`,
    )
  }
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

const inCi = ({ CI }) => Boolean(CI) && !["0", "false"].includes(CI)

// A CI machine holds one checkout and may have no right to clone its remote.
function stackSource(root, stack, env, log) {
  if (inCi(env) && !stack.ref)
    return { dir: root, stack: { ...stack, ref: "this checkout" } }
  const ref = stack.ref ?? "origin/main"
  const dir = stackDir(stack.project, env)
  const sha = syncStack(root, dir, ref, log)
  return { dir, stack: { ...stack, ref }, version: ` (${sha.slice(0, 9)})` }
}

// Starts the services nobody serves, in this user's daemon. It never starts a
// copy of a service whose data lives in another user's daemon, and never
// recreates a running container: either would lose data for every env.
export async function ensureStack({
  root,
  stack: configured,
  log = console.log,
  env = process.env,
}) {
  const { project } = configured
  const owners = ownersDir(project, env)
  return withStackLock(`${stackDir(project, env)}.lock`, async () => {
    const { dir, stack, version = "" } = stackSource(root, configured, env, log)
    const { down, served, portless, definitions } = await inspectStack(
      dir,
      stack,
    )
    recordOwners(owners, served, log)
    if (down.length) {
      const me = process.getuid?.()
      const away = elsewhere({
        down,
        owners: readOwners(owners),
        me,
        hasContainer: (service) => ran(stack, service),
      })
      if (away.length && env.WORKER_ENV_STACK_TAKEOVER !== "1") {
        const users = [...new Set(away.map((s) => readOwners(owners)[s]))]
          .map(userName)
          .join(", ")
        throw new StackError(
          `Shared ${away.join(", ")} of ${stack.project} are down. They last ran in the Docker daemon of ${users}, which holds their data and which you cannot reach. Ask ${users} to run \`worker up\`, or set WORKER_ENV_STACK_TAKEOVER=1 to start new, empty ones in your own daemon.`,
        )
      }
      log(`Starting shared ${down.join(", ")} from ${stack.ref}${version}`)
      try {
        await startServices(dir, stack, definitions, down, portless, (name) => {
          if (!portless.includes(name))
            recordOwners(owners, { [name]: process.getuid?.() ?? 0 }, log)
        })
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
      recordOwners(owners, (await inspectStack(dir, stack)).served, log)
    }
    const drifted = driftedServices(dir, stack)
    if (drifted.length)
      log(
        `Shared ${drifted.join(", ")} run from another definition than ${stack.ref}; worker-env never recreates shared containers.`,
      )
  })
}
