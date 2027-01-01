import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { readSets, removeSet, updateSet, writeSets } from "../src/sets.mjs"
import { acquireLock, releaseLock, stateDir } from "../src/state.mjs"
import { sleep } from "../src/process.mjs"
import { waitFor } from "../support/checkouts.mjs"

const DEAD = 999_999_999

function checkout(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-env-lock-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  stateDir(root)
  return root
}

const lockOf = (root) => join(root, ".worker", "dev.lock")

function leaveStaleLock(root) {
  mkdirSync(lockOf(root))
  writeFileSync(join(lockOf(root), "owner"), JSON.stringify({ pid: DEAD }))
}

// A process that takes the lock as a supervisor does, then writes `<name>.held`
// or `<name>.refused` and stays. With `pause`, it waits for `<name>.go` at the
// moment it is about to remove a lock.
function contender(t, root, name, pause) {
  const dir = join(root, name)
  const script = join(dir, "supervisor.mjs")
  const state = new URL("../src/state.mjs", import.meta.url).href
  mkdirSync(dir)
  writeFileSync(
    script,
    `import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
const say = (what) => fs.writeFileSync(${JSON.stringify(dir)} + "." + what, "")
if (${pause}) {
  let paused = false
  for (const name of ["rmSync", "renameSync"]) {
    const real = fs[name]
    fs[name] = (path, ...rest) => {
      if (!paused && path === ${JSON.stringify(lockOf(root))}) {
        paused = true
        say("paused")
        while (!fs.existsSync(${JSON.stringify(`${dir}.go`)}))
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
      return real(path, ...rest)
    }
  }
  syncBuiltinESMExports()
}
const { acquireLock } = await import(${JSON.stringify(state)})
try {
  await acquireLock(process.argv[2])
  say("held")
} catch {
  say("refused")
}
setTimeout(() => {}, 60_000)
`,
  )
  const child = spawn(process.execPath, [script, root, "development"], {
    stdio: "inherit",
  })
  t.after(() => child.kill("SIGKILL"))
  return {
    pid: child.pid,
    is: (what) => existsSync(`${dir}.${what}`),
    resume: () => writeFileSync(`${dir}.go`, ""),
  }
}

test("one process takes over the lock of a dead one, however slowly", async (t) => {
  const root = checkout(t)
  leaveStaleLock(root)
  const settled = ({ is }) => is("held") || is("refused")
  const slow = contender(t, root, "slow", true)
  await waitFor(() => slow.is("paused"))
  const quick = contender(t, root, "quick", false)
  await Promise.race([waitFor(() => settled(quick)), sleep(2000)])
  slow.resume()
  await waitFor(() => settled(slow) && settled(quick), 40_000)
  const holders = [slow, quick].filter(({ is }) => is("held"))
  assert.equal(holders.length, 1)
  const owner = JSON.parse(readFileSync(join(lockOf(root), "owner"), "utf8"))
  assert.equal(owner.pid, holders[0].pid)
})

test("only the holder of the lock changes the sets, one mode at a time", async (t) => {
  const root = checkout(t)
  const set = (id) => ({ id, ready: true, resources: {} })
  const sets = { development: set("a"), fakes: set("b") }
  writeSets(root, sets)
  leaveStaleLock(root)
  assert.throws(() => updateSet(root, "fakes", set("c")), /no longer holds/)
  await assert.rejects(removeSet(root, "fakes"), /no longer holds/)
  releaseLock(root)
  assert.ok(existsSync(lockOf(root)), "another process's lock stays")
  assert.deepEqual(readSets(root), sets)

  await acquireLock(root)
  updateSet(root, "fakes", set("c"))
  assert.deepEqual(readSets(root), { ...sets, fakes: set("c") })
  await removeSet(root, "fakes")
  assert.deepEqual(readSets(root), { development: sets.development })
  releaseLock(root)
  assert.ok(!existsSync(lockOf(root)))
})
