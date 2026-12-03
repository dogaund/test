#!/usr/bin/env node
/**
 * Единая цепочка проверок без дублей (разбор S21: цикл ~1221 с, из них
 * ~65 % — повторы: vitest шёл трижды — pnpm test, arch6:compare, pnpm ci;
 * test-encoding — в lint, guard и build; typecheck — отдельно и внутри build).
 *
 *   pnpm check        — PR-набор: encoding, typecheck ∥ lint, гарды, guard:schemas,
 *                       vitest (один прогон, JSON-отчёт), integration, golden:verify,
 *                       arch6:compare по тому же отчёту (+ офлайн-бенч);
 *                       guard:negative — только если менялись гарды.
 *   pnpm ci           — прежний состав `ci` (typecheck, lint, guard, test, bench),
 *                       но test-encoding один раз и typecheck ∥ lint.
 *   pnpm check:full   — всё: + typecheck:tests, guard:negative всегда, build.
 *
 * Флаги: --keep-going (не останавливаться на первом падении),
 *        --negative (принудительно guard:negative), --no-negative.
 * В конце — таблица длительностей; код выхода 1, если что-то упало.
 */
import { spawn, spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const args = new Set(process.argv.slice(2))
const MODE = args.has("--full") ? "full" : args.has("--ci") ? "ci" : "check"
const KEEP_GOING = args.has("--keep-going")
const node = (script, ...rest) => [process.execPath, script, ...rest]
const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm"
const pnpm = (...rest) => [pnpmBin, ...rest]
const bin = name => path.join(root, "node_modules", ".bin", process.platform === "win32" ? `${name}.cmd` : name)

/** guard:negative нужен, только когда менялись сами гарды или их контроли. */
function guardsChanged() {
  const run = spawnSync("git", ["status", "--porcelain", "--", "scripts/check-architecture-guards.mjs", "scripts/guards"], { cwd: root, encoding: "utf8" })
  if (run.status !== 0) return true // нет git — не рискуем
  if (run.stdout.trim()) return true
  const last = spawnSync("git", ["diff", "--name-only", "HEAD~1", "HEAD", "--", "scripts/check-architecture-guards.mjs", "scripts/guards"], { cwd: root, encoding: "utf8" })
  return last.status !== 0 || Boolean(last.stdout.trim())
}

const ENCODING = { name: "test-encoding", cmd: node("scripts/test-encoding.mjs") }
const TYPECHECK = { name: "typecheck", cmd: pnpm("typecheck") }
const ESLINT = { name: "eslint (cache)", cmd: [bin("eslint"), ".", "--cache", "--cache-location", "node_modules/.cache/eslint/"] }
const GUARDS = { name: "arch guards", cmd: node("scripts/check-architecture-guards.mjs") }
const DEPCRUISE = { name: "depcruise", cmd: node("scripts/guards/depcruise.mjs") }
const SCHEMAS = { name: "guard:schemas", cmd: node("scripts/guards/core-schemas.mjs") }
const TEST = { name: "vitest (PR)", cmd: pnpm("test") }
const INTEGRATION = { name: "test:integration", cmd: pnpm("test:integration") }
const GOLDEN = { name: "golden:verify", cmd: pnpm("golden:verify") }
const ARCH6 = { name: "arch6:compare (reuse tests)", cmd: pnpm("arch6:compare") }
const BENCH = { name: "bench:economy offline", cmd: pnpm("bench:economy", "--offline") }
const TYPECHECK_TESTS = { name: "typecheck:tests", cmd: pnpm("typecheck:tests") }
const NEGATIVE = { name: "guard:negative", cmd: node("scripts/guards/negative-control.mjs") }
const BUILD = { name: "next build", cmd: [bin("next"), "build", "--webpack"] }

const runNegative = args.has("--negative") || MODE === "full" || (!args.has("--no-negative") && MODE === "check" && guardsChanged())
/** Шаг — объект или массив (параллельная группа: на 2 ядрах tsc ∥ eslint ≈ ×1,5). */
const PLAN = {
  ci: [ENCODING, [TYPECHECK, ESLINT], GUARDS, DEPCRUISE, TEST, BENCH],
  check: [ENCODING, [TYPECHECK, ESLINT], GUARDS, DEPCRUISE, SCHEMAS, TEST, INTEGRATION, GOLDEN, ARCH6, ...(runNegative ? [NEGATIVE] : [])],
  full: [ENCODING, [TYPECHECK, ESLINT], TYPECHECK_TESTS, GUARDS, DEPCRUISE, SCHEMAS, TEST, INTEGRATION, GOLDEN, ARCH6, NEGATIVE, BUILD],
}[MODE]

function run(step) {
  return new Promise(resolve => {
    const started = Date.now()
    const [cmd, ...rest] = step.cmd
    const child = spawn(cmd, rest, { cwd: root, stdio: "inherit", shell: process.platform === "win32" })
    child.on("close", code => resolve({ name: step.name, code: code ?? 1, ms: Date.now() - started }))
    child.on("error", () => resolve({ name: step.name, code: 1, ms: Date.now() - started }))
  })
}

const results = []
const startedAll = Date.now()
console.log(`check-all: режим ${MODE}${MODE === "check" ? `, guard:negative ${runNegative ? "включён" : "пропущен (гарды не менялись)"}` : ""}`)
for (const step of PLAN) {
  const group = Array.isArray(step) ? step : [step]
  console.log(`\n▶ ${group.map(s => s.name).join(" ∥ ")}`)
  const done = await Promise.all(group.map(run))
  results.push(...done)
  if (!KEEP_GOING && done.some(r => r.code !== 0)) break
}
console.log("\n| шаг | код | сек |\n|---|---:|---:|")
for (const r of results) console.log(`| ${r.name} | ${r.code} | ${(r.ms / 1000).toFixed(1)} |`)
console.log(`| **итого** | | **${((Date.now() - startedAll) / 1000).toFixed(1)}** |`)
process.exitCode = results.some(r => r.code !== 0) ? 1 : 0
