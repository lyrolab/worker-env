#!/usr/bin/env node
import { WaitError, down, status, up } from "../src/commands.mjs"
import { ConfigError } from "../src/config.mjs"
import { init } from "../src/init.mjs"
import { SetsError } from "../src/sets.mjs"
import { verify } from "../src/verify.mjs"

const commands = { up, down, status, init, verify }
const usage = `Usage: worker <command>

Commands:
  up [--fakes [--fresh]]
                  install, start the env in the background and print its URLs;
                  with --fakes, every paid service is fake and the data is apart,
                  and --fresh empties that data first
  down [--keep | --fakes]
                  stop the env of this checkout and remove its data;
                  with --keep, the next up resumes the data;
                  with --fakes, only the fakes stop and lose their data
  status [--json] print the env of this checkout; exit 1 when none runs
  init [--check]  write .claude/rules/worker-env.md; with --check, exit 1 when it differs
  verify [--wait SECONDS] -- COMMAND [ARG...]
                  run COMMAND once one of the host's heavy-command slots is free`

const [name, ...args] = process.argv.slice(2)
const command = commands[name]
if (!command) {
  console.error(usage)
  process.exit(name === undefined || name === "--help" || name === "-h" ? 0 : 1)
}

try {
  process.exitCode = await command(args)
} catch (error) {
  console.error(
    [ConfigError, SetsError, WaitError].some((type) => error instanceof type)
      ? error.message
      : error.stack,
  )
  process.exitCode = 1
}
