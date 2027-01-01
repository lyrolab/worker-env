// The data of an env: one set per mode in `.worker/sets.json`, each an env id
// with the resources and ports it was created with, named from before its
// creation until all of it is dropped. A `ready` set is kept: the next
// `worker up` resumes it, and no failure, signal or other checkout drops it. Any
// other set goes with its supervisor. The file records the checkout it belongs
// to, so a copied `.worker` never reaches the original's data.
import { readFileSync, rmSync } from "node:fs"
import { provider } from "./resources.mjs"
import { setsFile, writeJson } from "./state.mjs"

export const DEVELOPMENT = "development"
export const FAKES = "fakes"

export class SetsError extends Error {}

// Any problem but an absent file throws: reading it as "no sets" would start a
// new set and lose track of the development data.
export function readSets(root) {
  const file = setsFile(root)
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return {}
    throw error
  }
  const saved = JSON.parse(text)
  if (saved.root !== root) {
    if (!Object.values(saved.sets).some(({ ready }) => ready)) return {}
    throw new SetsError(
      `${file} names the data of ${saved.root}, not of this checkout. Delete ${file} if this checkout is a copy.`,
    )
  }
  return saved.sets
}

export function writeSets(root, sets) {
  if (Object.keys(sets).length) writeJson(setsFile(root), { root, sets })
  else rmSync(setsFile(root), { force: true })
}

const idsByMode = (sets, wanted) =>
  Object.fromEntries(
    Object.entries(sets)
      .filter(([, { ready }]) => Boolean(ready) === wanted)
      .map(([mode, { id }]) => [mode, id]),
  )

// The ids by mode of what the sets hold besides the env that runs: `kept` is
// resumed by the next `worker up`, `leftover` could not be dropped yet.
export function otherData(root, running) {
  const { [running]: _, ...sets } = readSets(root)
  return { kept: idsByMode(sets, true), leftover: idsByMode(sets, false) }
}

// What cannot be read, such as another user's checkout, may be kept data.
export function keepsSet(root, id) {
  try {
    return Object.values(readSets(root)).some(
      (set) => set.ready && set.id === id,
    )
  } catch {
    return true
  }
}

export const providers = (resources) =>
  Object.entries(resources).map(([name, options]) => ({
    name,
    resource: provider(options),
  }))

const placesOf = (resources) =>
  providers(resources)
    .map(
      ({ name, resource }) =>
        `${name} (${resources[name].type} at ${resource.address})`,
    )
    .sort()
    .join(", ")

// Resumed elsewhere, a set would look empty and lose track of its data.
export function assertSamePlaces(mode, { id, resources: kept }, resources) {
  const [before, now] = [placesOf(kept), placesOf(resources)]
  if (before !== now)
    throw new SetsError(
      `The ${mode} data ${id} was created with the resources ${before || "none"}, and the config now has ${now || "none"}. Run with the config and variables it was created with, or remove it with \`worker down\`.`,
    )
}

// Resolves to whether every resource was dropped.
async function dropResources(id, resources) {
  let dropped = true
  for (const { name, resource } of [...resources].reverse())
    await resource.drop(id).catch((error) => {
      dropped = false
      console.error(`Could not drop resource ${name}: ${error.message}`)
    })
  return dropped
}

// Drops the resources a set was created with, whatever the config says now. The
// set is marked unusable first, so a removal interrupted halfway is never
// resumed as if its data were whole, and stays named until all is dropped.
export async function removeSet(root, mode) {
  const set = readSets(root)[mode]
  if (!set) return true
  writeSets(root, { ...readSets(root), [mode]: { ...set, ready: false } })
  if (!(await dropResources(set.id, providers(set.resources)))) return false
  const { [mode]: _, ...others } = readSets(root)
  writeSets(root, others)
  return true
}
