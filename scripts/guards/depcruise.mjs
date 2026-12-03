#!/usr/bin/env node
/**
 * ARCH7 §5.1 (этап 7.0): dependency-cruiser для lib/** (pnpm depcruise; входит в pnpm guard).
 *
 * 1. Запускает локально установленный dependency-cruiser с правилами
 *    scripts/guards/dependency-cruiser.cjs, вывод — JSON во временный файл.
 * 2. Разбирает результат (depcruise-check.mjs): правила слоёв, циклы против
 *    общего с гардом R25 baseline scripts/guards/baselines/import-cycles.json,
 *    сверка графа dependency-cruiser с графом R25, полнота охвата lib/**.
 *
 * Код выхода: 0 — нарушений нет; 1 — нарушения или сбой запуска.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { analyzeCruise } from "./depcruise-check.mjs"
import { libValueGraph } from "./arch7.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const bin = path.join(root, "node_modules", "dependency-cruiser", "bin", "dependency-cruiser.mjs")
if (!fs.existsSync(bin)) {
  console.error("ОШИБКА: dependency-cruiser не установлен — выполните pnpm install (devDependency dependency-cruiser).")
  process.exit(1)
}

const out = path.join(os.tmpdir(), `mcp-hub-depcruise-${process.pid}.json`)
const started = Date.now()
const run = spawnSync(process.execPath, [bin, "--config", "scripts/guards/dependency-cruiser.cjs", "--output-type", "json", "--output-to", out, "lib"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
if (!fs.existsSync(out)) {
  console.error(`ОШИБКА: dependency-cruiser не выдал результат (код ${run.status}).`)
  console.error((run.stderr || run.stdout || "").trim())
  process.exit(1)
}
let cruise
try { cruise = JSON.parse(fs.readFileSync(out, "utf8")) } finally { fs.rmSync(out, { force: true }) }

const read = rel => fs.readFileSync(path.join(root, rel), "utf8")
const baseline = JSON.parse(read("scripts/guards/baselines/import-cycles.json")).edges
const walk = (dir, acc = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, acc)
    else if (/\.(?:ts|tsx|mts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) acc.push(path.relative(root, full).split(path.sep).join("/"))
  }
  return acc
}
const libFiles = walk(path.join(root, "lib"))
const { default: ts } = await import("typescript")
const r25 = libValueGraph({ root, ts })

const { errors, warnings, stats } = analyzeCruise({ cruise, baseline, r25, libFiles })
for (const warning of warnings) console.warn("WARN:", warning)
const seconds = ((Date.now() - started) / 1000).toFixed(1)
if (errors.length) {
  console.error(`DEPENDENCY-CRUISER: ${errors.length} нарушений (${stats.modules} модулей, ${stats.edges} рёбер, ${seconds} с)`)
  for (const error of errors) console.error("  " + error)
  process.exit(1)
}
console.log(`DEPENDENCY-CRUISER: 0 нарушений — ${stats.modules} модулей, ${stats.edges} рёбер, ${stats.cycleEdges} рёбер известных циклов (baseline), ${seconds} с`)
