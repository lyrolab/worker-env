// A `docker` whose Mongo container answers after a delay the test sets. As with
// the real one, a command in the container outlives a killed `docker exec`.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

const DOCKER = `#!/usr/bin/env node
const { spawn } = require("node:child_process")
const [command, , ...exec] = process.argv.slice(2)
if (require("node:fs").existsSync(__dirname + "/hangs")) setTimeout(() => {}, 90_000)
else if (command === "inspect") console.log("true")
else {
  // macOS has no timeout(1).
  const [file, ...args] = exec.slice(process.platform === "darwin" ? exec.indexOf("mongosh") : 0)
  const child = spawn(file, args, { detached: true, stdio: ["ignore", "inherit", "inherit"] })
  child.once("exit", (code) => process.exit(code ?? 137))
}
`

const MONGOSH = `#!/usr/bin/env node
const { appendFileSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs")
const at = (name) => __dirname + "/" + name
const [, database, , script] = process.argv.slice(2)
const operation = ["dropDatabase", "listDatabases", "replaceOne"].find((name) => script.includes(name))
appendFileSync(at("log"), operation + " " + database + " " + process.pid + "\\n")
setTimeout(() => {
  if (operation === "replaceOne") writeFileSync(at("databases/" + database), "")
  if (operation === "dropDatabase") rmSync(at("databases/" + database), { force: true })
  if (operation === "listDatabases")
    console.log(JSON.stringify(readdirSync(at("databases")).map((name) => [name, null])))
}, Number(readFileSync(at("delay"), "utf8")))
`

export function stubDocker() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "worker-env-docker-")))
  const at = (name) => join(dir, name)
  mkdirSync(at("databases"))
  for (const [name, script] of Object.entries({
    docker: DOCKER,
    mongosh: MONGOSH,
  })) {
    writeFileSync(at(name), script)
    chmodSync(at(name), 0o755)
  }
  writeFileSync(at("delay"), "0")
  return {
    env: {
      FIXTURE_MONGO: "stub",
      PATH: `${dir}${delimiter}${process.env.PATH}`,
    },
    delay: (ms) => writeFileSync(at("delay"), String(ms)),
    hang: () => writeFileSync(at("hangs"), ""),
    databases: () => readdirSync(at("databases")),
    // What ran in the container, oldest first.
    calls: (operation) =>
      (existsSync(at("log")) ? readFileSync(at("log"), "utf8") : "")
        .split("\n")
        .filter((line) => line.startsWith(operation))
        .map((line) => {
          const [, database, pid] = line.split(" ")
          return { database, pid: Number(pid) }
        }),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  }
}
