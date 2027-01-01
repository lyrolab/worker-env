import { appendFileSync } from "node:fs"

const { ENV_ID, API_URL, DATABASE_URL, FAIL } = process.env
appendFileSync(
  "setup.txt",
  `${[ENV_ID, API_URL, DATABASE_URL].filter(Boolean).join(" ")}\n`,
)
if (FAIL) process.exit(1)
