// Throwaway checkouts of the fixture app, shared by the test files.
import { spawn } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sleep } from "../src/process.mjs"

const bin = fileURLToPath(new URL("../bin/worker.mjs", import.meta.url))
const fixture = fileURLToPath(new URL("../fixture", import.meta.url))
const checkouts = []

export function checkout() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "worker-env-test-")))
  cpSync(fixture, dir, {
    recursive: true,
    filter: (path) => !path.includes(".worker"),
  })
  checkouts.push(dir)
  return dir
}

// The checkout is gone once a test fails, so its output shows why a service
// stopped.
const serviceLogs = (dir) =>
  ["api", "web", "built"]
    .map((name) => join(dir, ".worker", `${name}.log`))
    .filter((file) => existsSync(file))
    .map((file) => `\n${file}:\n${readFileSync(file, "utf8").slice(-2000)}`)
    .join("\n")

export function startWorker(cwd, args, env = {}, options = {}) {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd,
    env: { ...process.env, ...env },
    ...options,
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => (stdout += chunk))
  child.stderr.on("data", (chunk) => (stderr += chunk))
  const done = new Promise((resolve) =>
    child.once("close", (code) => {
      if (code && args[0] === "up") stderr += serviceLogs(cwd)
      resolve({ code, stdout, stderr })
    }),
  )
  return { child, done }
}

export const worker = (cwd, args, env) => startWorker(cwd, args, env).done

export async function removeCheckouts(env) {
  await Promise.all(
    checkouts.filter(existsSync).map((dir) => worker(dir, ["down"], env)),
  )
  for (const dir of checkouts) rmSync(dir, { recursive: true, force: true })
}

export const runtime = (dir) =>
  JSON.parse(readFileSync(join(dir, ".worker", "runtime.json"), "utf8"))

export const servicePids = (dir) =>
  Object.values(runtime(dir).services).map((service) => service.pid)

export async function waitFor(condition, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("timed out")
    await sleep(20)
  }
}
