// The data of an env that outlives its supervisor: one set per mode, each an
// env id with the resources and ports it was created with. `.worker/sets.json`
// exists from the first hand-over on. While it names an id, no failure, signal
// or other checkout drops that id's resources. It records the checkout it
// belongs to, so a copied `.worker` never reaches the original's data.
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { provider } from "./resources.mjs"
import { writeJson } from "./state.mjs"

export const DEVELOPMENT = "development"
export const FAKES = "fakes"

export class SetsError extends Error {}

const setsFile = (root) => join(root, ".worker", "sets.json")

// Any problem but an absent file throws: reading it as "no sets" would start a
// new set and lose track of the development data.
export function readSets(root) {
  const file = setsFile(root)
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return undefined
    throw error
  }
  const saved = JSON.parse(text)
  if (saved.root !== root)
    throw new SetsError(
      `${file} names the data of ${saved.root}, not of this checkout. Delete ${file} if this checkout is a copy.`,
    )
  return saved.sets
}

export function writeSets(root, sets) {
  if (Object.keys(sets).length) writeJson(setsFile(root), { root, sets })
  else rmSync(setsFile(root), { force: true })
}

// The ids of the data a next `worker up` resumes, by mode.
export const keptData = (root) =>
  Object.fromEntries(
    Object.entries(readSets(root) ?? {})
      .filter(([, { ready }]) => ready)
      .map(([mode, { id }]) => [mode, id]),
  )

// What cannot be read, such as another user's checkout, may be kept data.
export function keepsSet(root, id) {
  try {
    return Object.values(readSets(root) ?? {}).some((set) => set.id === id)
  } catch {
    return true
  }
}

export const providers = (resources) =>
  Object.entries(resources).map(([name, options]) => ({
    name,
    resource: provider(options),
  }))

// Resolves to whether every resource was dropped.
export async function dropResources(id, resources) {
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
  const set = readSets(root)?.[mode]
  if (!set) return true
  writeSets(root, { ...readSets(root), [mode]: { ...set, ready: false } })
  if (!(await dropResources(set.id, providers(set.resources)))) return false
  const { [mode]: _, ...others } = readSets(root)
  writeSets(root, others)
  return true
}
