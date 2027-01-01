import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { planCollection } from "../src/collect.mjs"
import { leadsGroupIn, sleep } from "../src/process.mjs"
import { keepsSet, writeSets } from "../src/sets.mjs"
import { isSupervisor, stateDir, writeRuntime } from "../src/state.mjs"

const HOST = "this-host"
const DEAD = 101
const LIVE = 202
const isLive = (pid) => pid === LIVE
const owner = (pid, extra = {}) => ({
  host: HOST,
  pid,
  root: "/checkout",
  groups: [],
  ...extra,
})

test("collects envs whose recorded supervisor is dead on this host", () => {
  const plan = planCollection({
    host: HOST,
    isLive,
    records: [
      {
        resource: "db",
        id: "app_worker_000000000001",
        owner: owner(DEAD, { groups: [11, 12] }),
      },
      {
        resource: "cache",
        id: "app_worker_000000000001",
        owner: owner(DEAD, { groups: [11, 12] }),
      },
      { resource: "db", id: "app_worker_000000000002", owner: owner(LIVE) },
    ],
  })
  assert.deepEqual(plan, [
    {
      id: "app_worker_000000000001",
      pid: DEAD,
      resources: ["db", "cache"],
      groups: [
        { pgid: 11, root: "/checkout" },
        { pgid: 12, root: "/checkout" },
      ],
    },
  ])
})

test("leaves live, foreign, ownerless and malformed owners alone", () => {
  const plan = planCollection({
    host: HOST,
    isLive,
    records: [
      { resource: "db", id: "app_worker_000000000002", owner: owner(LIVE) },
      {
        resource: "db",
        id: "app_worker_000000000003",
        owner: owner(DEAD, { host: "other-host" }),
      },
      { resource: "db", id: "app_worker_000000000004", owner: undefined },
      {
        resource: "db",
        id: "app_worker_000000000005",
        owner: { host: HOST, pid: "101", root: "/checkout" },
      },
    ],
  })
  assert.deepEqual(plan, [])
})

test("keeps an env when one of its owner records names a live supervisor", () => {
  const plan = planCollection({
    host: HOST,
    isLive,
    records: [
      { resource: "db", id: "app_worker_000000000006", owner: owner(DEAD) },
      { resource: "cache", id: "app_worker_000000000006", owner: owner(LIVE) },
    ],
  })
  assert.deepEqual(plan, [])
})

test("leaves kept data to its checkout, and collects it after", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-env-kept-")))
  const id = "app_worker_000000000007"
  const plan = () =>
    planCollection({
      host: HOST,
      isLive,
      isKept: keepsSet,
      records: [
        {
          resource: "db",
          id,
          owner: { host: HOST, supervisor: DEAD, root, groups: [] },
        },
      ],
    }).map((env) => env.id)
  try {
    stateDir(root)
    assert.deepEqual(plan(), [id], "never kept")
    writeSets(root, { development: { id, ready: true } })
    assert.deepEqual(plan(), [])

    writeSets(root, { development: { id, ready: false } })
    assert.deepEqual(plan(), [id], "recorded, and not kept")

    writeFileSync(join(root, ".worker", "sets.json"), "unreadable")
    assert.deepEqual(plan(), [], "what cannot be read is kept")

    writeSets(root, { development: { id: "app_worker_000000000008" } })
    assert.deepEqual(plan(), [id], "no longer named")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  assert.deepEqual(plan(), [id], "a deleted checkout")
})

test("only the user reads the files that hold credentials", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-env-mode-")))
  const file = join(root, ".worker", "sets.json")
  const mode = (path) => statSync(path).mode & 0o777
  const expose = (path) => {
    writeFileSync(path, "{}")
    chmodSync(path, 0o644)
  }
  try {
    stateDir(root)
    expose(`${file}.${process.pid}.tmp`)
    writeSets(root, { development: {} })
    writeRuntime(root, {})
    assert.equal(mode(file), 0o600)
    assert.equal(mode(join(root, ".worker", "runtime.json")), 0o600)
    expose(file)
    stateDir(root)
    assert.equal(mode(file), 0o600, "an existing file is corrected")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a supervisor belongs to its checkout only, not to one whose path it starts with", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-env-owner-")))
  const script = join(root, "supervisor.mjs")
  writeFileSync(script, "setInterval(() => {}, 1000)")
  const child = spawn(process.execPath, [script, `${root}-2`, "fakes"])
  try {
    await once(child, "spawn")
    await sleep(100)
    assert.equal(isSupervisor(child.pid, `${root}-2`), true)
    assert.equal(isSupervisor(child.pid, root), false)
  } finally {
    child.kill("SIGKILL")
    rmSync(root, { recursive: true, force: true })
  }
})

test("a process group counts as the checkout's only while its leader runs from it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-env-group-")))
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: root,
    detached: true,
    stdio: "ignore",
  })
  try {
    assert.equal(leadsGroupIn(child.pid, root), true)
    assert.equal(
      leadsGroupIn(child.pid, join(root, "sub")),
      false,
      "another directory",
    )
    assert.equal(
      leadsGroupIn(process.pid, root),
      false,
      "not from the checkout",
    )
  } finally {
    process.kill(-child.pid, "SIGKILL")
    await sleep(100)
    rmSync(root, { recursive: true, force: true })
  }
  assert.equal(leadsGroupIn(child.pid, root), false, "a dead leader")
})
