// Detached supervisor of one worker env, started by `worker up` with the checkout
// root, the mode and `fresh` to empty that mode's data first. Any service exit,
// failed startup or termination signal tears the whole env down and drops its
// resources; logs stay in .worker/. SIGUSR2 asks it to stop and keep its data, or
// to remove the kept fakes while it runs development: see the requests in
// state.mjs. Data once kept is dropped only by the idle stop of its mode,
// `--fresh` and `worker down`: see sets.mjs. `worker down` starts this script with
// `remove`, and `fakes` to remove only those, to drop what no supervisor dropped.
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
import { stopLocalOrphans } from "./collect.mjs"
import { holdPort, passThrough } from "./passthrough.mjs"
import { RESOURCE_TYPES } from "./resources.mjs"
import {
  DEVELOPMENT,
  FAKES,
  assertSamePlaces,
  providers,
  readSets,
  removeSet,
  updateSet,
} from "./sets.mjs"
import {
  LOCK_HELD_EXIT_CODE,
  LockHeldError,
  acquireLock,
  fakesRemovalRequest,
  handOverRequest,
  newEnvId,
  readRuntime,
  releaseLock,
  stateDir,
  withdrawFakesRemoval,
  withdrawHandOver,
  writeRuntime,
} from "./state.mjs"

const [root, mode = DEVELOPMENT, option] = process.argv.slice(2)
const state = stateDir(root)

try {
  await acquireLock(root)
} catch (error) {
  console.error(error.message)
  process.exit(error instanceof LockHeldError ? LOCK_HELD_EXIT_CODE : 1)
}

if (mode === "remove") {
  // It goes on when the command that started it no longer listens.
  for (const output of [process.stdout, process.stderr])
    output.on("error", () => {})
  let removed = true
  try {
    if (option === FAKES && readRuntime(root)?.mode === FAKES)
      await stopLocalOrphans(root)
    for (const kept of option ? [option] : Object.keys(readSets(root)))
      removed = (await removeSet(root, kept)) && removed
  } catch (error) {
    removed = false
    console.error(error.message)
  }
  releaseLock(root)
  process.exit(removed ? 0 : 1)
}
withdrawHandOver(root)
withdrawFakesRemoval(root)

const children = new Set()
// Versions that know nothing of sets collect a dead `pid`, even one they read
// long before, and leave a record without one alone. So it never has one.
const owner = { host: hostname(), supervisor: process.pid, root, groups: [] }
const ports = {}
let config
let runtime = {
  pid: process.pid,
  root,
  mode,
  removesFakes: true,
  status: "starting",
  startedAt: new Date().toISOString(),
}
let cleanupPromise
let fakesRemoval
let serverChange
const fronts = []
let connections = 0
let idleTimer

const save = (patch) => {
  runtime = { ...runtime, ...patch }
  writeRuntime(root, runtime)
}

const saveSet = (set) => updateSet(root, mode, set)

const track = (child) => {
  children.add(child)
  child.once("exit", () => children.delete(child))
  return child
}

// Comes before each step of the start, so that none begins once cleanup has.
function assertStarting() {
  if (cleanupPromise) throw new Error("The env is stopping")
}

// What the start creates, records or drops on a server, one at a time. Cleanup
// waits for the one in flight, which would otherwise outlive what it drops.
function onServer(change) {
  assertStarting()
  serverChange = change()
  return serverChange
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
    await serverChange?.catch(() => {})
    await removeUnlessKept(stoppedBy === "idle")
    await fakesRemoval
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
  process.on(signal, () => {
    void cleanup()
    // Tells the command that sent it, even when the record was deleted.
    save({})
  })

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

// The lock stays held until the removal ends, so no fakes start on that data.
function removeFakes() {
  if (mode !== DEVELOPMENT) {
    withdrawFakesRemoval(root)
    return
  }
  if (cleanupPromise) return
  fakesRemoval ??= removeSet(root, FAKES)
    .catch((error) =>
      console.error(`Could not remove the fakes data: ${error.message}`),
    )
    .then(() => {
      fakesRemoval = undefined
      withdrawFakesRemoval(root)
    })
}

process.on("SIGUSR2", () => {
  if (fakesRemovalRequest(root) === process.pid) removeFakes()
  if (handOverRequest(root) === process.pid) handOver()
})

async function assertWhole(set, resources) {
  assertSamePlaces(mode, set, config.resources)
  for (const { name, resource } of resources) {
    if (RESOURCE_TYPES[config.resources[name].type].volatile) continue
    const records = await resource.list(config.name)
    if (!records.some((record) => record.id === set.id))
      throw new Error(
        `resources.${name} no longer holds the ${mode} data ${set.id}; \`worker down\` removes what is left of it`,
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
  let sets = readSets(root)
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
    const removed = await onServer(() => removeSet(root, other))
    if (!removed && other === mode)
      throw new Error(
        `Could not remove the previous ${mode} data ${set.id}; \`worker down\` tries again and says more`,
      )
  }
  assertStarting()
  sets = readSets(root)
  if (!resumed) saveSet({ id, ready: false, resources: config.resources })

  // Strict URL parsers reject a label with `_` in it or `-` at its end.
  const domain = config.name.replace(/-+$/, "")
  const host = `${id.replaceAll("_", "-")}.${domain}.localhost`
  const values = { id, name: config.name, root, host }
  const exposed = {}
  for (const { name, resource } of resources) {
    await onServer(() =>
      resumed ? resource.recordOwner(id, owner) : resource.create(id, owner),
    )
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
  for (const [index, step] of resumed ? [] : config.setup.entries()) {
    assertStarting()
    await runStep({
      ...resolve(step, values),
      label: `setup[${index}]`,
      logFile: setupLog,
      onSpawn: track,
    })
  }

  for (const [name, service] of served) {
    const own = {
      ...values,
      port: String(services[name].privatePort),
      url: services[name].url,
      origin: services[name].origin,
    }
    await privatePorts[name].release()
    assertStarting()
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
  for (const { resource } of resources)
    await onServer(() => resource.recordOwner(id, owner))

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
  assertStarting()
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
