import { mkdirSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { taskDefinitions, taskPrompt } from "./fixtures.mjs"
const root = path.dirname(fileURLToPath(import.meta.url))
for (const task of taskDefinitions) {
  const directory = path.join(root, "tasks", task.id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(path.join(directory, "prompt.md"), taskPrompt(task) + "\n")
  writeFileSync(path.join(directory, "task.json"), JSON.stringify(task, null, 2) + "\n")
  writeFileSync(path.join(directory, "verify.sh"), `#!/bin/sh\nset -eu\nSCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec node "$SCRIPT_DIR/../../verify-task.mjs" "${task.id}" "$1"\n`, { mode: 0o755 })
}
