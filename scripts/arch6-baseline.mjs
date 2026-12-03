#!/usr/bin/env node
/**
 * ARCH6 этап 0: замеры «до/после» для приёмки каждого этапа.
 *
 *   node scripts/arch6-baseline.mjs record [--out FILE]            — снять замер (базовая сборка)
 *   node scripts/arch6-baseline.mjs compare BASE.json [--out FILE] — снять замер и сравнить с базой
 *   флаги: --skip-tests, --skip-bench, --reuse-tests [FILE]
 *
 * --reuse-tests: не перезапускать весь vitest, а взять JSON-отчёт последнего
 * `pnpm test` (reports/local/vitest-last.json). Отчёт берётся, только если он
 * свежее всех исходников (lib, app, components, hooks, tests, scripts, bench,
 * конфиги) — иначе тесты прогоняются как раньше. Экономит полный прогон
 * vitest (~4 мин на 2 ядрах) в цепочке test → arch6:compare.
 *
 * Что меряется:
 *  - `vitest run` (PR-профиль): время по стене, число файлов/кейсов, падения,
 *    20 самых медленных файлов (reporter=json);
 *  - офлайн-бенч экономии (`scripts/bench-economy.mjs`): токены по срезам,
 *    экономия A→C, вклад механик, ворота.
 *
 * Критерии compare (ТЗ ARCH6, ограничение 1): ворота бенча PASS; оценка
 * токенов ни одного среза не выросла больше чем на 2 %; нет падений тестов.
 * Отчёты — в reports/local/ (вне release-files.json).
 */
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const mode = args[0]
const flag = name => args.includes(name)
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
if (mode !== "record" && mode !== "compare") {
  console.error("использование: node scripts/arch6-baseline.mjs record|compare BASE.json [--out FILE] [--skip-tests] [--skip-bench]")
  process.exit(64)
}
const localDir = path.join(root, "reports", "local")
fs.mkdirSync(localDir, { recursive: true })
const require = createRequire(import.meta.url)
const vitestBin = () => path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs")

const SOURCE_DIRS = ["lib", "app", "components", "hooks", "tests", "scripts", "bench", "verify-scripts"]
const SOURCE_FILES = ["package.json", "pnpm-lock.yaml", "tsconfig.json", "vitest.config.mts"]
function newestSourceMtime() {
  let newest = 0
  const visit = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else newest = Math.max(newest, fs.statSync(full).mtimeMs)
    }
  }
  for (const dir of SOURCE_DIRS) if (fs.existsSync(path.join(root, dir))) visit(path.join(root, dir))
  for (const file of SOURCE_FILES) if (fs.existsSync(path.join(root, file))) newest = Math.max(newest, fs.statSync(path.join(root, file)).mtimeMs)
  return newest
}

function summarizeReport(report, wallMs, exitCode) {
  const files = (report.testResults ?? []).map(r => ({
    file: path.relative(root, r.name).replace(/\\/g, "/"),
    ms: Math.max(0, (r.endTime ?? 0) - (r.startTime ?? 0)),
    status: r.status,
    tests: (r.assertionResults ?? []).length,
  }))
  return {
    wallMs,
    exitCode,
    files: files.length,
    tests: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    skipped: report.numPendingTests,
    slowest: [...files].sort((a, b) => b.ms - a.ms).slice(0, 20),
    sumFileMs: files.reduce((s, f) => s + f.ms, 0),
  }
}

function reusedTests() {
  const i = args.indexOf("--reuse-tests")
  if (i < 0) return null
  const candidate = args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : path.join("reports", "local", "vitest-last.json")
  const file = path.resolve(root, candidate)
  if (!fs.existsSync(file)) { console.log(`--reuse-tests: нет ${path.relative(root, file)} — прогоняю тесты`); return null }
  if (fs.statSync(file).mtimeMs < newestSourceMtime()) { console.log(`--reuse-tests: ${path.relative(root, file)} старее исходников — прогоняю тесты`); return null }
  const report = JSON.parse(fs.readFileSync(file, "utf8"))
  const ends = (report.testResults ?? []).map(r => r.endTime ?? 0)
  const wallMs = ends.length && report.startTime ? Math.max(...ends) - report.startTime : null
  console.log(`--reuse-tests: использую ${path.relative(root, file)} (без повторного vitest)`)
  return { ...summarizeReport(report, wallMs, report.success === false ? 1 : 0), reused: path.relative(root, file) }
}

function measureTests() {
  const reused = reusedTests()
  if (reused) return reused
  const out = path.join(localDir, "arch6-vitest.json")
  fs.rmSync(out, { force: true })
  const started = Date.now()
  const run = spawnSync(process.execPath, [vitestBin(), "run", "--reporter=json", `--outputFile=${out}`], { cwd: root, stdio: ["ignore", "ignore", "inherit"] })
  const wallMs = Date.now() - started
  if (!fs.existsSync(out)) return { wallMs, exitCode: run.status, error: "vitest не записал JSON-отчёт" }
  const report = JSON.parse(fs.readFileSync(out, "utf8"))
  return summarizeReport(report, wallMs, run.status)
}

function measureBench() {
  const reportDir = path.join(localDir, "arch6-bench")
  fs.rmSync(reportDir, { recursive: true, force: true })
  const started = Date.now()
  const run = spawnSync(process.execPath, [path.join(root, "scripts", "bench-economy.mjs")], { cwd: root, stdio: "inherit", env: { ...process.env, MCP_HUB_BENCH_REPORT_DIR: reportDir } })
  const read = name => { const f = path.join(reportDir, name); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null }
  const comparison = read("bench-c22-ab-comparison.json")
  const gates = read("bench-c22-ab-gates.json")
  return {
    wallMs: Date.now() - started,
    exitCode: run.status,
    gatesPassed: gates?.passed ?? comparison?.passed ?? false,
    failures: gates?.failures ?? comparison?.failures ?? ["отчёт бенча не найден"],
    slices: Object.fromEntries((comparison?.slices ?? []).map(s => [s.slice, s])),
    baselineVsFull: comparison?.baselineVsFull ?? null,
    ablation: comparison?.ablation ?? [],
  }
}

const current = {
  generatedAt: new Date().toISOString(),
  release: (() => { try { return JSON.parse(fs.readFileSync(path.join(root, "update-manifest.json"), "utf8")).release ?? null } catch { return null } })(),
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  tests: flag("--skip-tests") ? null : measureTests(),
  bench: flag("--skip-bench") ? null : measureBench(),
}
const outFile = path.resolve(root, option("--out", path.join("reports", "local", mode === "record" ? "arch6-baseline.json" : "arch6-current.json")))
fs.writeFileSync(outFile, JSON.stringify(current, null, 2))
console.log(`замер записан: ${path.relative(root, outFile)}`)

if (mode === "record") process.exit(0)

const baseFile = args[1]
if (!baseFile || !fs.existsSync(baseFile)) { console.error(`нет файла базы: ${baseFile}`); process.exit(64) }
const base = JSON.parse(fs.readFileSync(baseFile, "utf8"))
const problems = []
const lines = ["# ARCH6: сравнение с базой", "", `база: ${base.release ?? "?"} (${base.generatedAt}) → сейчас: ${current.release ?? "?"} (${current.generatedAt})`, ""]
if (current.bench && base.bench) {
  if (!current.bench.gatesPassed) problems.push(`ворота бенча: ${current.bench.failures.join("; ")}`)
  lines.push("| срез | база, ток. | сейчас, ток. | Δ % |", "|---|---:|---:|---:|")
  for (const [slice, b] of Object.entries(base.bench.slices)) {
    const c = current.bench.slices[slice]
    if (!c) { problems.push(`срез ${slice} пропал`); continue }
    const delta = b.estimatedResultTokens > 0 ? (c.estimatedResultTokens - b.estimatedResultTokens) / b.estimatedResultTokens * 100 : 0
    if (delta > 2) problems.push(`срез ${slice}: токены +${delta.toFixed(2)} % (> 2 %)`)
    lines.push(`| ${slice} | ${b.estimatedResultTokens} | ${c.estimatedResultTokens} | ${delta.toFixed(2)} |`)
  }
  lines.push("", `экономия A→C: база ${base.bench.baselineVsFull?.savingPct ?? "?"} % → сейчас ${current.bench.baselineVsFull?.savingPct ?? "?"} %`, "")
}
if (current.tests && base.tests) {
  if (current.tests.failed) problems.push(`падений тестов: ${current.tests.failed}`)
  const pct = (a, b) => (b > 0 ? ((a - b) / b * 100).toFixed(1) : "—")
  lines.push("| тесты | база | сейчас | Δ % |", "|---|---:|---:|---:|",
    `| время по стене, мс | ${base.tests.wallMs} | ${current.tests.wallMs} | ${pct(current.tests.wallMs, base.tests.wallMs)} |`,
    `| файлов | ${base.tests.files} | ${current.tests.files} | ${pct(current.tests.files, base.tests.files)} |`,
    `| кейсов | ${base.tests.tests} | ${current.tests.tests} | ${pct(current.tests.tests, base.tests.tests)} |`,
    `| падений | ${base.tests.failed} | ${current.tests.failed} | |`, "")
}
lines.push(problems.length ? "## ПРОВАЛ\n\n" + problems.map(p => `- ${p}`).join("\n") : "## PASS — ограничения ARCH6 соблюдены")
const md = lines.join("\n") + "\n"
fs.writeFileSync(path.join(localDir, "arch6-compare.md"), md)
console.log(md)
process.exit(problems.length ? 1 : 0)
