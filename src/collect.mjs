// Collects envs whose supervisor died without tearing down (kill -9, reboot,
// deleted checkout). An env id is collected only when every owner recorded on
// its resources names a dead supervisor on this host: live envs, envs of other
// hosts, resources without a readable owner (a supervisor still starting) and
// the data a checkout still keeps stay. Orphaned services are stopped before
// their resources are dropped, or they would keep writing after the drop.
import { hostname } from "node:os"
import { killGroups, leadsGroupIn } from "./process.mjs"
import { provider } from "./resources.mjs"
import { keepsSet } from "./sets.mjs"
import { isSupervisor, readRuntime } from "./state.mjs"

const DONE = ["stopped", "failed"]

// `records` are `{ resource, id, owner }` from every provider's `list`.
export function planCollection({
  records,
  host,
  isLive,
  isKept = () => false,
}) {
  const envs = new Map()
  for (const { resource, id, owner } of records) {
    const env = envs.get(id) ?? { id, resources: [], owners: [] }
    env.resources.push(resource)
    if (owner) env.owners.push(owner)
    envs.set(id, env)
  }
  // Versions without sets recorded `pid`; see `owner` in supervisor.mjs.
  const pidOf = ({ pid, supervisor }) => supervisor ?? pid
  // Liveness first: a supervisor keeps its data before it exits, so data that
  // is not kept once the supervisor is dead never will be.
  const dead = (owner, id) =>
    owner.host === host &&
    Number.isInteger(pidOf(owner)) &&
    typeof owner.root === "string" &&
    !isLive(pidOf(owner), owner.root) &&
    !isKept(owner.root, id)
  return [...envs.values()]
    .filter(
      ({ id, owners }) =>
        owners.length && owners.every((owner) => dead(owner, id)),
    )
    .map(({ id, resources, owners }) => ({
      id,
      pid: pidOf(owners[0]),
      resources,
      groups: [
        ...new Map(
          owners.flatMap(({ root, groups }) =>
            (Array.isArray(groups) ? groups : []).map((pgid) => [
              `${pgid} ${root}`,
              { pgid, root },
            ]),
          ),
        ).values(),
      ],
    }))
}

// Services of this checkout's last env, when its supervisor died before
// recording them on a resource or the config declares none.
function localOrphans(root) {
  const runtime = readRuntime(root)
  if (!runtime?.pid || DONE.includes(runtime.status)) return []
  if (isSupervisor(runtime.pid, root)) return []
  return Object.values(runtime.services ?? {}).map(({ pid }) => ({
    pgid: pid,
    root,
  }))
}

async function stopOrphans(orphans, log) {
  const groups = orphans.filter(({ pgid, root }) => leadsGroupIn(pgid, root))
  for (const { pgid, root } of groups)
    log(`Stopping orphaned process group ${pgid} of ${root}`)
  await killGroups(groups.map(({ pgid }) => pgid))
}

export const stopLocalOrphans = (root, log = console.log) =>
  stopOrphans(localOrphans(root), log)

export async function collectDeadEnvs(root, config, log = console.log) {
  const resources = []
  const records = []
  for (const [name, options] of Object.entries(config.resources)) {
    const resource = provider(options)
    try {
      await resource.check(`resources.${name}`)
      for (const record of await resource.list(config.name))
        records.push({ ...record, resource: name })
      resources.push([name, resource])
    } catch (error) {
      console.error(
        `Skipping collection on resources.${name}: ${error.message}`,
      )
    }
  }
  const byName = Object.fromEntries(resources)
  const plan = planCollection({
    records,
    host: hostname(),
    isLive: isSupervisor,
    isKept: keepsSet,
  })

  await stopOrphans(
    [...localOrphans(root), ...plan.flatMap((env) => env.groups)],
    log,
  )

  for (const env of plan) {
    log(`Collecting worker env ${env.id} (dead supervisor ${env.pid})`)
    for (const name of env.resources)
      await byName[name]
        .drop(env.id)
        .catch((error) =>
          console.error(
            `Could not drop ${env.id} from resources.${name}: ${error.message}`,
          ),
        )
  }
}
