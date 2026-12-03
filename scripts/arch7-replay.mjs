#!/usr/bin/env node
/**
 * Реплей-стенд ARCH7 (офлайн, без модели): проигрывает записанные траектории
 * живых прогонов под обеими руками эксперимента и сравнивает, что хаб
 * отправил бы модели.
 *
 *   node scripts/arch7-replay.mjs --config bench/arch7-ab.config.X1.dahl.json \
 *        --runs <каталог с *.trajectory.jsonl> [--out reports/local/arch7-replay/X1.json]
 *        [--tasks short-1,cmd-1] [--context 128000]
 *
 * Траектории пишет arch7-live-ab.mjs рядом с *.metrics.json
 * (<experiment>-<task>-<arm>-r<rep>-<ts>.trajectory.jsonl).
 *
 * Отчёт — по провайдерам из конфига отдельно (вердикт на пару «провайдер +
 * модель»): стоимость входа в «токенах-эквивалентах полного входа» —
 * незакэшированная часть × 1 + кэшируемый префикс × cache.read.k + новая
 * часть × cache.write.k (для провайдеров с кэшем), иначе весь вход × 1.
 * Префикс считается кэш-хитом, только если запрос идёт в пределах TTL —
 * в реплее время не моделируется, поэтому это оценка СВЕРХУ для кэша.
 *
 * Детерминизм проверяется в самом прогоне (A/A реплея обязан дать 0).
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { taskDefinitions, taskPrompt, fixtureFiles } from "../bench/fixtures.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const argv = process.argv.slice(2)
const option = (name, fallback = null) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }

const configFile = option("--config")
const runsDir = option("--runs")
if (!configFile || !runsDir) {
  console.error("использование: node scripts/arch7-replay.mjs --config <config.json> --runs <каталог траекторий> [--out FILE] [--tasks a,b] [--context N]")
  process.exit(64)
}
const config = JSON.parse(fs.readFileSync(path.resolve(root, configFile), "utf8"))
const experiment = path.basename(configFile).replace(/^arch7-ab\.config\./, "").replace(/\.json$/, "")
const out = path.resolve(root, option("--out", path.join("reports", "local", "arch7-replay", `${experiment}.json`)))
const onlyTasks = option("--tasks")?.split(",").map(s => s.trim()).filter(Boolean) ?? null

function taskById(id) {
  const fromDefs = taskDefinitions.find(t => t.id === id)
  if (fromDefs) return { prompt: taskPrompt(fromDefs), files: fixtureFiles(fromDefs) }
  const dir = path.join(root, "bench", "tasks", id)
  const prompt = fs.existsSync(path.join(dir, "prompt.md")) ? fs.readFileSync(path.join(dir, "prompt.md"), "utf8") : `задача ${id}`
  return { prompt, files: {} }
}

const items = []
for (const file of fs.readdirSync(path.resolve(root, runsDir))) {
  if (!file.endsWith(".trajectory.jsonl")) continue
  const m = /^(.+?)-([a-z]+-\d+|[a-z-]+)-(A|B)-r(\d+)-\d+\.trajectory\.jsonl$/.exec(file)
  // <experiment>-<task>-<arm>-r<rep>-<ts>: задача — всё между префиксом эксперимента и рукой.
  const match = m ?? /^(.*)-(A|B)-r(\d+)-\d+\.trajectory\.jsonl$/.exec(file)
  if (!match) continue
  let task, arm, rep
  if (m) { task = m[2]; arm = m[3]; rep = m[4] } else {
    const head = match[1]; arm = match[2]; rep = match[3]
    task = head.split("-").slice(-2).join("-")
  }
  if (onlyTasks && !onlyTasks.includes(task)) continue
  const { prompt, files } = taskById(task)
  // id уникален по файлу: в одном каталоге бывают записи разных экспериментов
  // (X0 и X8 с одинаковыми task/arm/rep) — по task-arm-rep они склеивались.
  const exp = m ? m[1] : match[1].split("-").slice(0, -2).join("-")
  const stamp = /-(\d+)\.trajectory\.jsonl$/.exec(file)?.[1] ?? ""
  items.push({ id: `${exp}-${task}-${arm}-r${rep}-${stamp}`, task, recordedArm: arm, prompt, files, trajectory: path.resolve(root, runsDir, file) })
}
if (!items.length) { console.error(`нет траекторий (*.trajectory.jsonl) в ${runsDir}`); process.exit(1) }

const arms = Object.entries(config.arms).map(([name, arm]) => ({ name, env: { ...(arm.env ?? {}) } }))
const manifest = { experiment, arms, items, out, contextTokens: Number(option("--context", "128000")) }
const manifestFile = path.join(os.tmpdir(), `arch7-replay-${process.pid}.json`)
fs.writeFileSync(manifestFile, JSON.stringify(manifest))

const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs")
const run = spawnSync(process.execPath, [vitest, "run", "--config", "verify-scripts/vitest.replay.config.mts"], { cwd: root, stdio: "inherit", env: { ...process.env, ARCH7_REPLAY_MANIFEST: manifestFile } })
fs.rmSync(manifestFile, { force: true })
if (run.status !== 0 || !fs.existsSync(out)) { console.error("реплей не выполнен"); process.exit(1) }

// ── сводка по провайдерам ───────────────────────────────────────────────
const report = JSON.parse(fs.readFileSync(out, "utf8"))
const providers = (config.providers ?? []).map(p => ({ id: p.id, model: p.model, cache: p.supportsCache ? { read: p.cache?.read?.k ?? 1, write: p.cache?.write?.k ?? 1 } : null }))
if (!providers.length) providers.push({ id: "без кэша", model: "", cache: null })

function inputCost(result, provider) {
  if (!provider.cache) return result.inputTokens
  let cost = 0
  for (const r of result.perRequest) cost += r.prefixTokens * provider.cache.read + (r.tokens - r.prefixTokens) * provider.cache.write
  return cost
}

const [armA, armB] = report.arms
const lines = []
const summary = { experiment, arms: report.arms, providers: [] }
for (const provider of providers) {
  const diffs = []
  for (const item of items) {
    const a = report.results.find(r => r.id === item.id && r.arm === armA)
    const b = report.results.find(r => r.id === item.id && r.arm === armB)
    if (!a || !b) continue
    const ca = inputCost(a, provider), cb = inputCost(b, provider)
    diffs.push({ id: item.id, task: item.task, a: ca, b: cb, ratio: ca > 0 ? cb / ca : 1, diverged: [a, b].some(r => r.divergence.scriptExhausted + r.divergence.unknownTools + r.divergence.unusedSteps > 0) })
  }
  const clean = diffs.filter(d => !d.diverged)
  const logs = clean.map(d => Math.log(d.ratio))
  const mean = logs.length ? logs.reduce((s, x) => s + x, 0) / logs.length : 0
  const geo = Math.exp(mean)
  summary.providers.push({ provider: provider.id, model: provider.model, pairs: diffs.length, clean: clean.length, costRatioBA: geo, perItem: diffs })
  lines.push(`| ${provider.id} ${provider.model ?? ""} | ${clean.length}/${diffs.length} | ${((geo - 1) * 100).toFixed(1)} % |`)
}
fs.writeFileSync(out.replace(/\.json$/, ".summary.json"), JSON.stringify(summary, null, 2))
console.log(`\nРЕПЛЕЙ ${experiment}: ${armB} против ${armA}, стоимость входа (геом. среднее отношения B/A)`)
console.log("| провайдер | чистые пары | B − A |\n|---|---:|---:|")
for (const line of lines) console.log(line)
console.log("Пары с расхождением сценария (модель под B «попросила» иное) исключены: их эффект мерить только живыми прогонами.")
