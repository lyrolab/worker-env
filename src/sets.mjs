// The data of an env that has been switched between its two modes: one set per
// mode, each an env id with its own resources and ports. `.worker/sets.json`
// exists from the first switch until `worker down` or the idle stop. While it
// names an id, no failure, signal or other checkout drops that id's resources.
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { writeJson } from "./state.mjs"

export const DEVELOPMENT = "development"
export const FAKES = "fakes"

const setsFile = (root) => join(root, ".worker", "sets.json")

// Any problem but an absent file throws: reading it as "no sets" would start a
// new set and lose track of the development data.
export function readSets(root) {
  let text
  try {
    text = readFileSync(setsFile(root), "utf8")
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return undefined
    throw error
  }
  return JSON.parse(text)
}

export const writeSets = (root, sets) => writeJson(setsFile(root), sets)

// An owner record without `pid`: versions of worker-env that know nothing of
// sets collect a dead `pid`, and leave a record without one alone.
export const heldOwner = ({ pid, ...owner }) => ({ ...owner, heldBy: pid })

// Another user's checkout may be unreadable: its held data stays.
export function keepsSet(owner, id) {
  try {
    const sets = readSets(owner.root) ?? {}
    return Object.values(sets).some((set) => set.id === id)
  } catch {
    return owner.heldBy !== undefined
  }
}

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

// Sets are marked unusable first, so a removal interrupted halfway is never
// resumed as if its data were whole. They stay named until all are dropped.
export async function removeSets(root, resources) {
  const sets = Object.entries(readSets(root) ?? {})
  writeSets(
    root,
    Object.fromEntries(
      sets.map(([mode, set]) => [mode, { ...set, ready: false }]),
    ),
  )
  let dropped = true
  for (const [, { id }] of sets)
    dropped = (await dropResources(id, resources)) && dropped
  if (dropped) rmSync(setsFile(root), { force: true })
  return dropped
}
