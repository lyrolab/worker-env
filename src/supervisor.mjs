// Detached supervisor of one worker env, started by `worker up` with the checkout
// root, the mode and `fresh` to empty that mode's data first. Any service exit,
// failed startup or termination signal tears the whole env down and drops its
// resources; logs stay in .worker/. SIGUSR2 asks it to stop and keep its data.
// From then on only the idle stop of a mode, `--fresh` and `worker down` drop
// that mode's data: see sets.mjs. `worker down` starts this script with `remove`
// to drop the data that no supervisor dropped.
// Each service port is a pass-through to the server's private port, and the env
// stops once no connection has been open on any of them for the idle timeout.
import { hostname } from "node:os"
import { join } from "node:path"
import {
  fakeEnv,
  idleTimeoutMs,
  loadConfig,
  paidServiceStates,
  resolveStep,
} from "./config.mjs"
import {
  heldPort,
  killGroups,
  runStep,
  spawnLogged,
  waitForHttp,
} from "./process.mjs"
import { holdPort, passThrough } from "./passthrough.mjs"
import { RESOURCE_TYPES } from "./resources.mjs"
import {
  DEVELOPMENT,
  FAKES,
  providers,
  readSets,
  removeSet,
  writeSets,
} from "./sets.mjs"
import {
  LOCK_HELD_EXIT_CODE,
  LockHeldError,
  acquireLock,
  newEnvId,
  releaseLock,
  stateDir,
  withdrawHandOver,
  writeRuntime,
} from "./state.mjs"

const [root, mode = DEVELOPMENT, option] = process.argv.slice(2)
const state = stateDir(root)

try {
  acquireLock(root)
} catch (error) {
  console.error(error.message)
  process.exit(error instanceof LockHeldError ? LOCK_HELD_EXIT_CODE : 1)
}

if (mode === "remove") {
  let removed = true
  try {
    for (const kept of Object.keys(readSets(root)))
      removed = (await removeSet(root, kept)) && removed
  } catch (error) {
    removed = false
    console.error(error.message)
  }
  releaseLock(root)
  process.exit(removed ? 0 : 1)
}
withdrawHandOver(root)

const children = new Set()
// Versions that know nothing of sets collect a dead `pid`, even one they read
// long before, and leave a record without one alone. So it never has one.
const owner = { host: hostname(), supervisor: process.pid, root, groups: [] }
const ports = {}
let config
let sets = {}
let runtime = {
  pid: process.pid,
  root,
  mode,
  status: "starting",
  startedAt: new Date().toISOString(),
}
let cleanupPromise
const fronts = []
let connections = 0
let idleTimer

const save = (patch) => {
  runtime = { ...runtime, ...patch }
  writeRuntime(root, runtime)
}

function saveSet(set) {
  const next = { ...sets, [mode]: set }
  writeSets(root, next)
  sets = next
}

const track = (child) => {
  children.add(child)
  child.once("exit", () => children.delete(child))
  return child
}

// What cannot be removed stays named, for the next `worker up` or `worker down`.
async function removeUnlessKept(always) {
  try {
    if (always || !readSets(root)[mode]?.ready) await removeSet(root, mode)
  } catch (error) {
    console.error(`Could not remove the ${mode} data: ${error.message}`)
  }
}

function cleanup({ error, stoppedBy } = {}) {
  cleanupPromise ??= (async () => {
    if (error) console.error(error)
    clearTimeout(idleTimer)
    save({ status: "stopping", ...(stoppedBy && { stoppedBy }) })
    await killGroups([...children].map((child) => child.pid))
    await removeUnlessKept(stoppedBy === "idle")
    save({
      status: error ? "failed" : "stopped",
      ...(error && { error }),
      stoppedAt: new Date().toISOString(),
    })
    releaseLock(root)
    console.log(`Worker env ${runtime.id} stopped`)
    process.exit(error ? 1 : 0)
  })()
  return cleanupPromise
}

// Only the moves between "some connection open" and "none open" matter: the
// idle countdown starts when the last connection closes.
function onConnections() {
  const open = fronts.reduce((total, front) => total + front.connections(), 0)
  const changed = !open !== !connections
  connections = open
  if (changed) armIdle()
}

function armIdle() {
  clearTimeout(idleTimer)
  if (cleanupPromise || runtime.status !== "running") return
  if (connections) {
    save({ idleSince: null })
    return
  }
  save({ idleSince: new Date().toISOString() })
  idleTimer = setTimeout(() => {
    console.log(`No connection for ${runtime.idleTimeoutMs} ms; stopping`)
    void cleanup({ stoppedBy: "idle" })
  }, runtime.idleTimeoutMs)
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => void cleanup())

// Data is kept before anything stops, so a switch interrupted at any point
// leaves it to the next `worker up`. An env that never ran has none to keep.
function handOver() {
  if (cleanupPromise) return
  if (runtime.status === "running")
    try {
      saveSet({
        id: runtime.id,
        ready: true,
        resources: config.resources,
        ports,
      })
    } catch (error) {
      console.error(`Could not keep the data: ${error.message}`)
      withdrawHandOver(root)
      return
    }
  void cleanup()
}
process.on("SIGUSR2", handOver)

const placesOf = (resources) =>
  providers(resources)
    .map(
      ({ name, resource }) =>
        `${name} (${resources[name].type} at ${resource.address})`,
    )
    .sort()
    .join(", ")

async function assertWhole({ id, resources: kept }, resources) {
  const [before, now] = [placesOf(kept), placesOf(config.resources)]
  if (before !== now)
    throw new Error(
      `The ${mode} data ${id} was created with the resources ${before || "none"}, and the config now has ${now || "none"}. Run with the config and variables it was created with, or remove it with \`worker down\`.`,
    )
  for (const { name, resource } of resources) {
    if (RESOURCE_TYPES[config.resources[name].type].volatile) continue
    const records = await resource.list(config.name)
    if (!records.some((record) => record.id === id))
      throw new Error(
        `resources.${name} no longer holds the ${mode} data ${id}; \`worker down\` removes what is left of it`,
      )
  }
}

async function reservePort(name, wanted, listen) {
  ports[name] = await listen(wanted)
  if (wanted && ports[name] !== wanted)
    console.log(`Port ${wanted} of ${name} was taken; using ${ports[name]}`)
}

async function start() {
  save({})
  sets = readSets(root)
  config = await loadConfig(root, mode)
  const paidServices = paidServiceStates(config, mode)
  save({ name: config.name, idleTimeoutMs: idleTimeoutMs(config) })
  if (Object.keys(paidServices).length) save({ paidServices })
  const faked = fakeEnv(config, paidServices)
  const resolve = (step, values) =>
    resolveStep(root, { ...step, env: { ...step.env, ...faked } }, values)
  const served = Object.entries(config.services).filter(
    ([, { fakesOnly }]) => mode === FAKES || !fakesOnly,
  )

  const resources = providers(config.resources)
  const known = sets[mode]
  const keeping = Object.values(sets).some(({ ready }) => ready)
  const fresh = mode === FAKES && option === "fresh"
  const resumed = known?.ready && !fresh ? known : undefined
  const id = resumed?.id ?? newEnvId(config.name)
  save({ id })
  for (const { name, resource } of resources)
    await resource.check(`resources.${name}`)
  if (resumed) await assertWhole(resumed, resources)
  for (const [other, set] of Object.entries(sets)) {
    if (other === mode ? resumed : set.ready) continue
    if (!(await removeSet(root, other)) && other === mode)
      throw new Error(
        `Could not remove the previous ${mode} data ${set.id}; \`worker down\` tries again and says more`,
      )
  }
  if (cleanupPromise) return
  sets = readSets(root)
  if (!resumed) saveSet({ id, ready: false, resources: config.resources })

  const host = `${id.replaceAll("_", "-")}.${config.name}.localhost`
  const values = { id, name: config.name, root, host }
  const exposed = {}
  for (const { name, resource } of resources) {
    if (cleanupPromise) return
    if (resumed) await resource.recordOwner(id, owner)
    else await resource.create(id, owner)
    const resourceValues = resource.values(id)
    exposed[name] = { type: config.resources[name].type, ...resourceValues }
    for (const [key, value] of Object.entries(resourceValues))
      values[`${name}.${key}`] = value
  }
  save({ resources: exposed })

  // The other mode's origins are part of its data, so nothing else gets its ports.
  for (const [other, set] of Object.entries(sets))
    if (other !== mode)
      for (const port of Object.values(set.ports ?? {})) await holdPort(port)

  const services = {}
  const privatePorts = {}
  for (const [name, service] of Object.entries(config.services)) {
    const serves = served.some(([other]) => other === name)
    if (serves) privatePorts[name] = await heldPort()
    const privatePort = privatePorts[name]?.port
    await reservePort(name, resumed?.ports?.[name], async (wanted) => {
      if (!serves) return holdPort(wanted)
      const front = await passThrough(privatePort, onConnections, wanted)
      fronts.push(front)
      return front.port
    })
    const port = ports[name]
    const url = `http://127.0.0.1:${port}`
    const origin = service.browser ? `http://${host}:${port}` : url
    if (serves)
      services[name] = {
        port,
        privatePort,
        url,
        origin,
        browser: service.browser,
        log: join(state, `${name}.log`),
      }
    Object.assign(values, {
      [`${name}.port`]: String(port),
      [`${name}.url`]: url,
      [`${name}.origin`]: origin,
    })
  }
  save({ services })

  const setupLog = join(state, "setup.log")
  for (const [index, step] of resumed ? [] : config.setup.entries())
    await runStep({
      ...resolve(step, values),
      label: `setup[${index}]`,
      logFile: setupLog,
      onSpawn: track,
    })

  for (const [name, service] of served) {
    const own = {
      ...values,
      port: String(services[name].privatePort),
      url: services[name].url,
      origin: services[name].origin,
    }
    await privatePorts[name].release()
    if (cleanupPromise) return
    const child = track(
      spawnLogged({
        ...resolve(service, own),
        logFile: services[name].log,
      }),
    )
    services[name].pid = child.pid
    child.once(
      "error",
      (error) =>
        void cleanup({ error: `${name} failed to start: ${error.message}` }),
    )
    child.once("exit", (code, signal) => {
      if (!cleanupPromise)
        void cleanup({
          error: `${name} exited (${signal ?? code}); see .worker/${name}.log`,
        })
    })
  }
  save({ services })

  owner.groups = Object.values(services).map((service) => service.pid)
  for (const { resource } of resources) await resource.recordOwner(id, owner)

  const running = () => !cleanupPromise
  const ready = await Promise.all(
    served.map(([name, service]) =>
      waitForHttp(
        `http://127.0.0.1:${services[name].privatePort}${service.health}`,
        {
          timeoutMs: config.startTimeoutMs,
          isAlive: running,
        },
      ),
    ),
  )
  if (!running()) return
  const late = served.filter((_, index) => !ready[index])
  if (late.length)
    throw new Error(
      `${late.map(([name]) => name).join(", ")} did not answer health within ${config.startTimeoutMs} ms`,
    )

  if (keeping) saveSet({ id, ready: true, resources: config.resources, ports })
  save({ status: "running", readyAt: new Date().toISOString() })
  console.log(`Worker env ${id} is running`)
  armIdle()
}

start().catch((error) => {
  if (!cleanupPromise) void cleanup({ error: error.message })
})
