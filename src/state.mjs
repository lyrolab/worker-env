import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { commandLine, isAlive } from "./process.mjs"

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

// Versions that left these files readable by all may have run here before, or
// still run. Another user's files are theirs to correct.
export function protectState(root) {
  for (const file of [runtimeFile(root), setsFile(root)])
    for (const path of [file, `${file}.tmp`])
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
export function writeJson(file, value, temporary = `${file}.tmp`) {
  const fd = openSync(temporary, "w", PRIVATE)
  try {
    fchmodSync(fd, PRIVATE)
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, file)
}

export const writeRuntime = (root, runtime) =>
  writeJson(runtimeFile(root), runtime)

// Commands that run at the same time may write the same request.
const writeRequest = (file, pid) =>
  writeJson(file, { pid }, `${file}.${process.pid}.tmp`)

// Names the supervisor asked to stop and keep its data. It is written before
// the signal, so another command sees the request whatever happens to this one.
const handOverFile = (root) => join(root, ".worker", "hand-over.json")

export const handOverRequest = (root) => readJson(handOverFile(root))?.pid

export const requestHandOver = (root, pid) =>
  writeRequest(handOverFile(root), pid)

export const withdrawHandOver = (root) =>
  rmSync(handOverFile(root), { force: true })

// Names the supervisor asked to remove the fakes while it runs development.
const fakesRemovalFile = (root) => join(root, ".worker", "remove-fakes.json")

export const fakesRemovalRequest = (root) =>
  readJson(fakesRemovalFile(root))?.pid

export const requestFakesRemoval = (root, pid) =>
  writeRequest(fakesRemovalFile(root), pid)

export const withdrawFakesRemoval = (root) =>
  rmSync(fakesRemovalFile(root), { force: true })

const lockDir = (root) => join(root, ".worker", "dev.lock")

export const readLockOwner = (root) => readJson(join(lockDir(root), "owner"))

function ofAnotherUser(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === "EPERM"
  }
}

// A reused pid would otherwise make an unrelated process look like this
// checkout's supervisor. A live process whose command line is hidden (another
// user's, on a host that mounts /proc with hidepid) counts as a supervisor:
// dropping a live env's resources is worse than keeping a dead one's.
export function isSupervisor(pid, root) {
  if (!isAlive(pid)) return false
  const command = commandLine(pid)
  if (command === "") return ofAnotherUser(pid)
  const [, args] = command.split(`${SUPERVISOR_SCRIPT} ${root}`)
  return args !== undefined && SUPERVISOR_ARGS.test(args)
}

// Between mkdir and writing the owner file the lock has no owner yet; a fresh
// ownerless lock is a supervisor starting, not a stale one.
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

export function acquireLock(root) {
  const dir = lockDir(root)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(dir)
      writeFileSync(join(dir, "owner"), JSON.stringify({ pid: process.pid }))
      return
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      if (!readLockOwner(root) && startingLock(root))
        throw new LockHeldError(`A worker env is starting in ${root}`)
      const pid = liveSupervisor(root)
      if (pid)
        throw new LockHeldError(
          `A worker env already runs in ${root} (supervisor pid ${pid})`,
        )
      rmSync(dir, { recursive: true, force: true })
    }
  }
  throw new Error(`Could not acquire ${dir}`)
}

export function releaseLock(root) {
  const owner = readLockOwner(root)
  if (!owner || owner.pid === process.pid)
    rmSync(lockDir(root), { recursive: true, force: true })
}
