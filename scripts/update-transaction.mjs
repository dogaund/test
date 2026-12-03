import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { managedName } from "./update-archive.mjs"

export async function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`
  await fsp.writeFile(temp, JSON.stringify(value), { mode: 0o600 })
  await fsp.rename(temp, file)
}

function validate(root, journal) {
  const control = path.join(root, ".mcp-hub-updater")
  if (!journal || !Array.isArray(journal.targets) || !Array.isArray(journal.existing) ||
    path.dirname(journal.backup ?? "") !== control || !/^rollback-[\w-]+$/.test(path.basename(journal.backup)) ||
    journal.targets.some(name => typeof name !== "string" || !(name === ".next" || managedName(name)) || name.includes("\\") || name.split("/").some(part => !part || part === "." || part === ".." || part.includes(":"))) ||
    journal.existing.some(name => !journal.targets.includes(name))) throw Error("Повреждённый журнал обновления; автоматическое изменение файлов запрещено")
}

export async function createTransaction(root, entries, release) {
  const incoming = [...new Set(entries.map(entry => entry.name.startsWith("reports/") ? entry.name : entry.name.split("/")[0]))]
  // ТЗ-АРХ-3 (§3.2.2): ingest-economy.ts слит в core/tool-result-ingestor.ts —
  // файл исчез из манифеста, но обязан быть удалён со старых установок
  // (targets строятся из incoming, поэтому удалённые файлы нужно называть явно).
  const obsolete = [
    ...(incoming.includes("vitest.config.mts") ? ["vitest.config.ts"] : []),
    ...(incoming.includes("lib/mcp-hub/agent/core/tool-result-ingestor.ts") && !entries.some(entry => entry.name === "lib/mcp-hub/agent/ingest-economy.ts")
      ? ["lib/mcp-hub/agent/ingest-economy.ts"]
      : []),
  ]
  const targets = [...new Set([...incoming, ...obsolete, ".next"])]
  const journal = { release, backup: path.join(root, ".mcp-hub-updater", `rollback-${Date.now()}-${process.pid}`), targets, existing: targets.filter(name => fs.existsSync(path.join(root, name))) }
  validate(root, journal)
  await fsp.mkdir(journal.backup, { recursive: true })
  await writeJson(path.join(root, ".mcp-hub-updater", "transaction.json"), journal)
  return { journal, incoming }
}

export async function applyTransaction(root, stage, journal, incoming) {
  validate(root, journal)
  for (const name of journal.targets) {
    const destination = path.join(root, name), backup = path.join(journal.backup, name)
    await fsp.mkdir(path.dirname(backup), { recursive: true })
    if (fs.existsSync(destination)) await fsp.rename(destination, backup)
    if (incoming.includes(name)) {
      await fsp.mkdir(path.dirname(destination), { recursive: true })
      await fsp.rename(path.join(stage, name), destination)
    }
  }
}

export async function rollbackTransaction(root, journal) {
  validate(root, journal)
  for (const name of journal.targets.slice().reverse()) {
    const destination = path.join(root, name), backup = path.join(journal.backup, name)
    if (fs.existsSync(backup)) {
      await fsp.rm(destination, { recursive: true, force: true })
      await fsp.rename(backup, destination)
    } else if (!journal.existing.includes(name)) await fsp.rm(destination, { recursive: true, force: true })
  }
  await fsp.rm(path.join(root, ".mcp-hub-updater", "transaction.json"), { force: true })
}
