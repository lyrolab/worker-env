import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { commandLine, isAlive } from "./process.mjs"
import { acquire } from "./verify.mjs"

export const SUPERVISOR_SCRIPT = "supervisor.mjs"
export const LOCK_HELD_EXIT_CODE = 3
// What may follow the root, so that `/app` is not taken for `/app-2`.
const SUPERVISOR_ARGS = /^( (development|fakes|remove)( (fresh|fakes))?)?$/

export const newEnvId = (name) =>
  `${name}_worker_${randomBytes(6).toString("hex")}`

export function stateDir(root) {
  const dir = join(root, ".worker")
  mkdirSync(dir, { recursive: true })
  if (realpathSync(dir) !== dir)
    throw new Error(`${dir} must be a real directory of this checkout`)
  protectState(root)
  const ignore = join(dir, ".gitignore")
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n")
  return dir
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

// Both hold the URLs of resources, credentials included.
const PRIVATE = 0o600
const runtimeFile = (root) => join(root, ".worker", "runtime.json")
export const setsFile = (root) => join(root, ".worker", "sets.json")

// What a process writes before it takes effect, named after it so that no two
// share one. Older versions shared the name without a pid.
const temporary = (path) => `${path}.${process.pid}.tmp`
const TEMPORARY = /^(.+\.json|dev\.lock)(?:\.(\d+))?\.tmp$/

function temporaries(root) {
  try {
    return readdirSync(join(root, ".worker")).flatMap((name) => {
      const match = TEMPORARY.exec(name)
      const path = join(root, ".worker", name)
      return match ? [{ path, pid: match[2] && Number(match[2]) }] : []
    })
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return []
    throw error
  }
}

// Versions that left these files readable by all may have run here before, or
// still run. Another user's files are theirs to correct.
export function protectState(root) {
  const files = temporaries(root)
    .map(({ path }) => path)
    .filter((path) => path.includes(".json"))
  for (const path of [runtimeFile(root), setsFile(root), ...files])
    try {
      chmodSync(path, PRIVATE)
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EPERM"].includes(error.code)) throw error
    }
}

export const readRuntime = (root) => readJson(runtimeFile(root))

// Other processes read these files at any time, so they are replaced atomically,
// never seen half written. The mode is set apart too, since a temporary file
// left by a crash keeps its own.
export function writeJson(file, value) {
  const next = temporary(file)
  const fd = openSync(next, "w", PRIVATE)
  try {
    fchmodSync(fd, PRIVATE)
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`)
  } finally {
    closeSync(fd)
  }
  renameSync(next, file)
}

export const writeRuntime = (root, runtime) =>
  writeJson(runtimeFile(root), runtime)

// Names the supervisor asked to stop and keep its data. It is written before
// the signal, so another command sees the request whatever happens to this one.
const handOverFile = (root) => join(root, ".worker", "hand-over.json")

export const handOverRequest = (root) => readJson(handOverFile(root))?.pid

export const requestHandOver = (root, pid) =>
  writeJson(handOverFile(root), { pid })

export const withdrawHandOver = (root) =>
  rmSync(handOverFile(root), { force: true })

// Names the supervisor asked to remove the fakes while it runs development.
const fakesRemovalFile = (root) => join(root, ".worker", "remove-fakes.json")

export const fakesRemovalRequest = (root) =>
  readJson(fakesRemovalFile(root))?.pid

export const requestFakesRemoval = (root, pid) =>
  writeJson(fakesRemovalFile(root), { pid })

export const withdrawFakesRemoval = (root) =>
  rmSync(fakesRemovalFile(root), { force: true })

const lockDir = (root) => join(root, ".worker", "dev.lock")

export const readLockOwner = (root) => readJson(join(lockDir(root), "owner"))

// A reused pid would otherwise make an unrelated process look like this
// checkout's supervisor. A live process whose command line cannot be read (`ps`
// failed, or /proc is mounted with hidepid) counts as a supervisor: dropping a
// live env's resources is worse than keeping a dead one's.
export function isSupervisor(pid, root) {
  if (!isAlive(pid)) return false
  const command = commandLine(pid)
  if (command === "") return isAlive(pid)
  const args = supervisorArgs(command, root)
  return args !== undefined && SUPERVISOR_ARGS.test(args)
}

const supervisorArgs = (command, root) =>
  command.split(`${SUPERVISOR_SCRIPT} ${root}`)[1]

// What a supervisor was started for: a mode, or "remove". It is empty for versions
// without modes, and undefined when the command line cannot be read.
export const supervisorTask = (pid, root) =>
  supervisorArgs(commandLine(pid), root)?.trim().split(" ")[0]

// Older versions create the lock before its owner file; a fresh ownerless lock is
// a supervisor of theirs starting, not a stale one.
const startingLock = (root) => {
  try {
    return Date.now() - statSync(lockDir(root)).mtimeMs < 5_000
  } catch {
    return false
  }
}

export function liveSupervisor(root) {
  const owner = readLockOwner(root)
  return owner && isSupervisor(owner.pid, root) ? owner.pid : undefined
}

export class LockHeldError extends Error {}

export const ownsLock = (root) => readLockOwner(root)?.pid === process.pid

// The lock appears with its owner in it and goes as a whole, so no other process
// ever sees, or removes, half of one.
function takeFreeLock(root) {
  const next = temporary(lockDir(root))
  rmSync(next, { recursive: true, force: true })
  mkdirSync(next)
  writeFileSync(join(next, "owner"), JSON.stringify({ pid: process.pid }))
  try {
    if (existsSync(lockDir(root))) return false
    renameSync(next, lockDir(root))
    return true
  } catch (error) {
    if (["EEXIST", "ENOTEMPTY"].includes(error.code)) return false
    throw error
  } finally {
    rmSync(next, { recursive: true, force: true })
  }
}

function removeLock(root) {
  const gone = temporary(lockDir(root))
  renameSync(lockDir(root), gone)
  rmSync(gone, { recursive: true, force: true })
}

function assertNotHeld(root) {
  if (!readLockOwner(root) && startingLock(root))
    throw new LockHeldError(`A worker env is starting in ${root}`)
  const pid = liveSupervisor(root)
  if (pid)
    throw new LockHeldError(
      `A worker env already runs in ${root} (supervisor pid ${pid})`,
    )
}

// Only one process at a time judges a dead owner's lock and removes it, or a
// second one would remove the lock the first has just taken.
async function takeOverLock(root) {
  const turn = await acquire([`${lockDir(root)}.takeover`], 30)
  if (!turn) throw new LockHeldError(`Another process takes over ${root}`)
  try {
    if (existsSync(lockDir(root))) {
      assertNotHeld(root)
      removeLock(root)
    }
    if (!takeFreeLock(root))
      throw new LockHeldError(`A worker env is starting in ${root}`)
  } finally {
    await turn.release()
  }
}

// The holder also removes what dead processes, or versions that are gone, left
// half written.
export async function acquireLock(root) {
  if (!takeFreeLock(root)) {
    assertNotHeld(root)
    await takeOverLock(root)
  }
  for (const { path, pid } of temporaries(root))
    if (!isAlive(pid)) rmSync(path, { recursive: true, force: true })
}

export function releaseLock(root) {
  if (ownsLock(root)) removeLock(root)
}
