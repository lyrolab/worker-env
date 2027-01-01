import { spawn, spawnSync } from "node:child_process"
import { closeSync, openSync, readFileSync, realpathSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { collectDeadEnvs, stopLocalOrphans } from "./collect.mjs"
import {
  emptyDeclaredKeys,
  findRoot,
  loadConfig,
  resolveStep,
} from "./config.mjs"
import { isAlive, killGroups, runStep, sleep } from "./process.mjs"
import {
  DEVELOPMENT,
  FAKES,
  assertSamePlaces,
  otherData,
  readSets,
} from "./sets.mjs"
import { StackError, ensureStack } from "./stack.mjs"
import {
  LOCK_HELD_EXIT_CODE,
  SUPERVISOR_SCRIPT,
  fakesRemovalRequest,
  handOverRequest,
  liveSupervisor,
  protectState,
  readRuntime,
  requestFakesRemoval,
  requestHandOver,
  stateDir,
} from "./state.mjs"

const supervisorPath = realpathSync(
  fileURLToPath(new URL(SUPERVISOR_SCRIPT, import.meta.url)),
)

const SETTLED = ["running", "failed", "stopped"]

export function idleStopInMs(runtime, now = Date.now()) {
  if (runtime.status !== "running" || !runtime.idleTimeoutMs) return undefined
  if (!runtime.idleSince) return null
  return Math.max(
    0,
    Date.parse(runtime.idleSince) + runtime.idleTimeoutMs - now,
  )
}

const duration = (ms) => {
  const seconds = Math.ceil(ms / 1000)
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
}

function idleLine(runtime) {
  const remaining = idleStopInMs(runtime)
  if (remaining === undefined) return []
  if (remaining === null)
    return [
      `Connections are open; it stops ${duration(runtime.idleTimeoutMs)} after the last one closes.`,
    ]
  return [`Idle; it stops in ${duration(remaining)} unless a connection opens.`]
}

function paidLines(runtime) {
  const paid = Object.entries(runtime.paidServices ?? {})
  const width = Math.max(0, ...paid.map(([name]) => name.length))
  const reason = ({ key, state }) => {
    if (state === "real") return `${key} is set`
    return runtime.mode === FAKES ? "--fakes" : `${key} is not set`
  }
  return paid.map(
    ([name, service]) =>
      `  paid service ${name.padEnd(width)}  ${service.state}   (${reason(service)})`,
  )
}

function describe(runtime, root) {
  const services = Object.entries(runtime.services ?? {})
  const width = Math.max(0, ...services.map(([name]) => name.length))
  const lines = services.map(
    ([name, service]) =>
      `  ${name.padEnd(width)}  ${service.origin}${service.browser ? "   (browser)" : ""}`,
  )
  const logs = relative(process.cwd(), join(root, ".worker")) || "."
  return [
    `Worker env ${runtime.id} is ${runtime.status}${runtime.mode === FAKES ? " with fakes" : ""} (supervisor pid ${runtime.pid}).`,
    ...lines,
    ...paidLines(runtime),
    ...idleLine(runtime),
    `Logs in ${logs}/<service>.log, state in ${logs}/runtime.json. Stop it with \`worker down\`.`,
  ].join("\n")
}

function tail(file, lines = 20) {
  try {
    return readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .slice(-lines)
      .join("\n")
  } catch {
    return ""
  }
}

// Resolves once the supervisor `pid` reports a settled status or dies.
async function waitForSupervisor(root, pid, exited = () => !isAlive(pid)) {
  for (;;) {
    const runtime = readRuntime(root)
    const own = runtime?.pid === pid ? runtime : undefined
    if (own && SETTLED.includes(own.status)) return own
    if (exited()) {
      const last = readRuntime(root)
      return last?.pid === pid ? last : undefined
    }
    await sleep(200)
  }
}

const dataLines = ({ kept, leftover }) => [
  ...Object.entries(kept).map(
    ([mode, id]) =>
      `The ${mode} data ${id} is kept: \`worker up${mode === FAKES ? " --fakes" : ""}\` resumes it, \`worker down\` removes it.`,
  ),
  ...Object.entries(leftover).map(
    ([mode, id]) =>
      `The ${mode} data ${id} is left over and cannot be resumed: \`worker down\` removes it.`,
  ),
]

function report(runtime, root) {
  if (runtime?.status === "running") {
    console.log(describe(runtime, root))
    return 0
  }
  console.error(
    `Worker env failed: ${runtime?.error ?? "the supervisor exited before reporting"}`,
  )
  const supervisorLog = tail(join(root, ".worker", "supervisor.log"))
  if (supervisorLog)
    console.error(`\n.worker/supervisor.log:\n${supervisorLog}`)
  for (const line of dataLines(otherData(root))) console.error(line)
  return 1
}

async function existingEnv(root) {
  const pid = liveSupervisor(root)
  if (!pid) return undefined
  const runtime = await waitForSupervisor(root, pid)
  if (runtime?.status !== "running") {
    while (isAlive(pid)) await sleep(200)
    return undefined
  }
  return runtime
}

async function install(root, config, state) {
  const logFile = join(state, "install.log")
  closeSync(openSync(logFile, "w"))
  for (const [index, step] of config.install.entries()) {
    const resolved = resolveStep(root, step, { root })
    console.log(`Installing: ${[resolved.command, ...resolved.args].join(" ")}`)
    try {
      await runStep({ ...resolved, label: `install[${index}]`, logFile })
    } catch (error) {
      console.error(`${error.message}\n${tail(logFile)}`)
      return false
    }
  }
  return true
}

function startSupervisor(root, state, args) {
  const log = openSync(join(state, "supervisor.log"), "w")
  const child = spawn(process.execPath, [supervisorPath, root, ...args], {
    cwd: root,
    detached: true,
    stdio: ["ignore", log, log],
  })
  closeSync(log)
  child.unref()
  let exitCode
  child.once("exit", (code, signal) => (exitCode = code ?? signal))
  return { pid: child.pid, exitCode: () => exitCode }
}

const KEEP_REFUSED =
  "The env could not keep its data, so it still runs as before; see .worker/supervisor.log"
const OLDER_SUPERVISOR =
  "An older version of worker-env started this env and cannot keep its data. Run `worker down` first; that removes it."

// Asks the supervisor to stop and keep its data. Resolves to false when it
// refused and the env runs on. Repeating the request of another command, which
// may be dead, is harmless.
async function handOver(root, pid) {
  requestHandOver(root, pid)
  if (liveSupervisor(root) === pid) process.kill(pid, "SIGUSR2")
  const deadline = Date.now() + 60_000
  while (isAlive(pid)) {
    if (handOverRequest(root) !== pid) return false
    if (Date.now() > deadline)
      throw new Error(`Supervisor ${pid} did not stop in time`)
    await sleep(100)
  }
  return true
}

async function prepare(root, config, state) {
  if (config.stack)
    try {
      await ensureStack({ root, stack: config.stack })
    } catch (error) {
      if (!(error instanceof StackError)) throw error
      console.error(error.message)
      return false
    }
  await collectDeadEnvs(root, config)
  return install(root, config, state)
}

export async function up(args) {
  const unknown = args.filter((arg) => !["--fakes", "--fresh"].includes(arg))
  if (unknown.length) {
    console.error(`Unknown option ${unknown.join(" ")}`)
    return 1
  }
  const fresh = args.includes("--fresh")
  if (fresh && !args.includes("--fakes")) {
    console.error("--fresh empties the data of the fakes: use it with --fakes")
    return 1
  }
  const mode = args.includes("--fakes") ? FAKES : DEVELOPMENT
  const root = findRoot()
  protectState(root)
  readSets(root)
  if (mode === FAKES) await emptyDeclaredKeys(root)
  const config = await loadConfig(root, mode)
  const state = stateDir(root)

  let prepared = false
  for (;;) {
    const running = await existingEnv(root)
    if (running && handOverRequest(root) === running.pid) {
      await handOver(root, running.pid)
      continue
    }
    if (running && !fresh && (running.mode ?? DEVELOPMENT) === mode) {
      console.log(`Already running.\n${describe(running, root)}`)
      return 0
    }
    if (running && !running.mode) {
      console.error(OLDER_SUPERVISOR)
      return 1
    }
    const known = readSets(root)[mode]
    if (known?.ready && !fresh) assertSamePlaces(mode, known, config.resources)
    if (running) {
      console.log(`Stopping the ${running.mode} services; their data stays`)
      if (!(await handOver(root, running.pid))) {
        console.error(KEEP_REFUSED)
        return 1
      }
    }
    if (!prepared && !(await prepare(root, config, state))) {
      for (const line of dataLines(otherData(root))) console.error(line)
      return 1
    }
    prepared = true

    console.log(
      `Starting ${config.name} worker env${mode === FAKES ? " with fakes" : ""}`,
    )
    const supervisor = startSupervisor(root, state, [
      mode,
      ...(fresh ? ["fresh"] : []),
    ])
    const runtime = await waitForSupervisor(
      root,
      supervisor.pid,
      () => supervisor.exitCode() !== undefined,
    )
    if (supervisor.exitCode() !== LOCK_HELD_EXIT_CODE)
      return report(runtime, root)
    await sleep(200)
  }
}

// Whoever is signalled may have just stopped by itself.
function signal(pid, name) {
  if (isAlive(pid)) process.kill(pid, name)
}

async function stopEnv(root, pid) {
  const ofPid = (runtime) => (runtime?.pid === pid ? runtime : undefined)
  const before = ofPid(readRuntime(root))
  signal(pid, "SIGTERM")
  const deadline = Date.now() + 30_000
  while (isAlive(pid) && Date.now() < deadline) await sleep(100)
  if (isAlive(pid)) {
    process.kill(pid, "SIGKILL")
    // By now another env may have replaced the record.
    const { services } = ofPid(readRuntime(root)) ?? before ?? {}
    await killGroups(Object.values(services ?? {}).map(({ pid }) => pid))
    console.error(
      `Supervisor ${pid} did not stop in time; killed it and its services`,
    )
  }
  console.log(`Worker env ${before?.id} stopped`)
}

async function stopAndKeep(root) {
  const pid = liveSupervisor(root)
  if (pid) {
    const runtime = readRuntime(root)
    if (runtime?.pid === pid && !runtime.mode) {
      console.error(OLDER_SUPERVISOR)
      return 1
    }
    if (!(await handOver(root, pid))) {
      console.error(KEEP_REFUSED)
      return 1
    }
    protectState(root)
  }
  await stopLocalOrphans(root)
  console.log(
    [`No worker env runs in ${root}`, ...dataLines(otherData(root))].join("\n"),
  )
  return 0
}

const removeData = (root, { only = [], timeout } = {}) =>
  spawnSync(process.execPath, [supervisorPath, root, "remove", ...only], {
    cwd: root,
    stdio: "inherit",
    timeout,
  }).status

const removalFailed = (command) =>
  `Some data could not be removed and stays on record; run \`${command}\` again to retry. If its server is gone for good, delete its entry from .worker/sets.json.`
const CANNOT_REMOVE_FAKES =
  "An older version of worker-env started the development env that runs, and cannot remove the fakes meanwhile. Nothing was changed. Stop that env first, with `worker down --keep` to keep its data."

// Whoever holds the lock removes the fakes: their own supervisor as it stops, the
// one of development while it runs, or else a process started for it. So what
// runs is never judged at one moment and removed at another. A supervisor has one
// mode for life, hence stopping the one of the fakes never stops development.
async function removeFakes(root) {
  const deadline = Date.now() + 60_000
  let found = false
  let asked
  let awaited
  const wait = async (what) => {
    awaited = what
    await sleep(100)
  }
  while (Date.now() < deadline) {
    protectState(root)
    // Read before the sets, which then show what an answer did.
    const request = fakesRemovalRequest(root)
    const fakes = readSets(root)[FAKES]
    const pid = liveSupervisor(root)
    const runtime = pid && readRuntime(root)
    if (pid && runtime?.pid !== pid) {
      await wait(`supervisor ${pid} to report in .worker/runtime.json`)
      continue
    }
    if (runtime?.mode === FAKES) {
      found = true
      awaited = `supervisor ${pid} to stop the fakes`
      await stopEnv(root, pid)
      continue
    }
    if (!fakes) {
      console.log(
        found
          ? "Removed the data of fakes"
          : `No fakes run or are kept in ${root}; nothing to remove`,
      )
      return 0
    }
    found = true
    if (pid && !runtime.removesFakes) {
      console.error(CANNOT_REMOVE_FAKES)
      return 1
    }
    if (pid && asked !== pid) {
      asked = pid
      requestFakesRemoval(root, pid)
      signal(pid, "SIGUSR2")
    } else if (pid && request !== pid) {
      console.error(
        `Supervisor ${pid} could not remove the fakes; see .worker/supervisor.log`,
      )
      console.error(removalFailed("worker down --fakes"))
      return 1
    }
    if (pid) {
      await wait(`supervisor ${pid} to remove the data ${fakes.id}`)
      continue
    }
    const timeout = Math.max(1, deadline - Date.now())
    const status = removeData(root, { only: [FAKES], timeout })
    if (status === LOCK_HELD_EXIT_CODE)
      await wait("the lock .worker/dev.lock, which another process holds")
    else if (status === null)
      awaited = `the removal of the data ${fakes.id}, now stopped`
    else if (status !== 0) {
      console.error(removalFailed("worker down --fakes"))
      return 1
    }
  }
  console.error(
    `Gave up after 60 s of waiting for ${awaited}. Run \`worker down --fakes\` again to retry.`,
  )
  return 1
}

// Versions without sets recorded neither the resources to drop nor a failed drop,
// so only their state and log tell. Returns the id of an env of theirs whose
// resources may remain.
function unconfirmedRemoval(root) {
  const runtime = readRuntime(root)
  if (!runtime?.id || runtime.mode || runtime.root !== root) return undefined
  const { id, status, resources } = runtime
  const remains = ["stopped", "failed"].includes(status)
    ? tail(join(root, ".worker", "supervisor.log"), Infinity).includes(
        "Could not drop resource",
      )
    : !resources || Object.keys(resources).length > 0
  return remains ? id : undefined
}

export async function down(args) {
  const unknown = args.filter((arg) => !["--keep", "--fakes"].includes(arg))
  if (unknown.length) {
    console.error(`Unknown option ${unknown.join(" ")}`)
    return 1
  }
  const keep = args.includes("--keep")
  const fakes = args.includes("--fakes")
  if (keep && fakes) {
    console.error(
      "--fakes removes the data of the fakes: use it without --keep",
    )
    return 1
  }
  const root = findRoot()
  protectState(root)
  if (keep) return stopAndKeep(root)
  if (fakes) return removeFakes(root)
  for (;;) {
    const pid = liveSupervisor(root)
    if (pid) await stopEnv(root, pid)
    protectState(root)
    await stopLocalOrphans(root)
    const modes = Object.keys(readSets(root))
    if (!modes.length) {
      const older = unconfirmedRemoval(root)
      if (older) {
        console.error(
          `An older version of worker-env started ${older}, and its data may remain. The next \`worker up\` here, or in another checkout of the project, collects it.`,
        )
        return 1
      }
      if (!pid) console.log(`No worker env runs in ${root}`)
      return 0
    }
    const status = removeData(root)
    if (status === LOCK_HELD_EXIT_CODE) continue
    if (status !== 0) {
      console.error(removalFailed("worker down"))
      return 1
    }
    console.log(`Removed the data of ${modes.join(" and ")}`)
    return 0
  }
}

export async function status(args) {
  const root = findRoot()
  protectState(root)
  const pid = liveSupervisor(root)
  const runtime = pid ? readRuntime(root) : undefined
  const env = runtime?.pid === pid ? runtime : undefined
  // Versions without modes ran development only.
  const mode = env && (env.mode ?? DEVELOPMENT)
  const { kept, leftover } = otherData(root, mode)
  const stopped = Object.keys(kept).length ? "stopped" : "absent"
  if (args.includes("--json")) {
    const record = env
      ? { ...env, mode, idleStopInMs: idleStopInMs(env) }
      : { status: stopped, root }
    console.log(JSON.stringify({ ...record, kept, leftover }, null, 2))
  } else {
    console.log(
      [
        env ? describe(env, root) : `No worker env runs in ${root}`,
        ...dataLines({ kept, leftover }),
      ].join("\n"),
    )
  }
  return env?.status === "running" ? 0 : 1
}
