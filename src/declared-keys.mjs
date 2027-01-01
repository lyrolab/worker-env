// Sends the names of the keys a config declares. Loading the config is the only
// way to learn them, and it may copy a key to another variable: this process,
// whose output nobody reads, does it apart from the one that starts the fakes.
import { ConfigError, loadConfig } from "./config.mjs"

const answer = await loadConfig(process.argv[2]).then(
  ({ paidServices }) => ({
    keys: Object.values(paidServices).map(({ key }) => key),
  }),
  (error) => ({
    error: error instanceof ConfigError ? error.message : undefined,
  }),
)
process.send(answer, () => process.exit())
