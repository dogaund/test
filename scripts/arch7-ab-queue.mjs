#!/usr/bin/env node
// arch7-ab-queue.mjs — резюмируемая очередь живых A/B экспериментов (S21, РП-0.4).
// Замена одноразового run-remaining-ab.sh из s20: кроссплатформенно (Windows тоже,
// см. README-INSTALL-WINDOWS.md), ни одного абсолютного пути, лог очереди в JSONL.
//
// Свойства:
//   - завершённые эксперименты пропускаются (критерий: <X>.result.json в --out/<X>);
//   - прерванные докатываются: --resume <dir> подхватывает runs.json прошлой попытки;
//   - число полос не больше min(limits.maxConcurrent) активных провайдеров из
//     llm-providers.json (не хардкод): если у провайдера maxConcurrent=2 — 2 полосы;
//   - хаб проверяется GET --hub-url/api/agent/projects. При недоступности очередь
//     ОСТАНАВЛИВАЕТСЯ с понятной ошибкой. Чужие процессы не убивает. Автоперезапуск —
//     только хаба, запущенного самой очередью (--manage-hub), по сохранённому PID;
//   - лог: JSONL {at, experiment, event, detail} в <out>/ab-queue.jsonl.
//
// Использование:
//   node scripts/arch7-ab-queue.mjs --experiments X0,X12,X1 [--lanes 2]
//       [--out reports/arch7-ab/s21] [--hub-url http://127.0.0.1:3000]
//       [--log-dir logs] [--manage-hub] [--reps N] [--inter-run-delay-ms 15000]
//       [--max-runs N]

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, appendFileSync, openSync, closeSync, writeFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, "..")

// ---------- аргументы ----------
function option(name, def) {
  const i = process.argv.indexOf(name)
  if (i === -1) return def
  const v = process.argv[i + 1]
  return v && !v.startsWith("--") ? v : true
}
const experimentsArg = option("--experiments", null)
if (!experimentsArg || experimentsArg === true) {
  console.error("arch7-ab-queue: обязательно --experiments X0,X12,...")
  process.exit(2)
}
const EXPERIMENTS = String(experimentsArg).split(",").map(s => s.trim()).filter(Boolean)
const OUT = resolve(ROOT, String(option("--out", "reports/arch7-ab/s21")))
const HUB_URL = String(option("--hub-url", process.env.MCP_HUB_URL || "http://127.0.0.1:3000"))
const LOG_DIR = resolve(ROOT, String(option("--log-dir", "logs")))
const MANAGE_HUB = option("--manage-hub", false) === true
const EXTRA_ARGS = []
for (const extra of [["--reps"], ["--inter-run-delay-ms"], ["--max-runs"], ["--seed"], ["--provider"]]) {
  const v = option(extra[0], undefined)
  if (v !== undefined && v !== true) EXTRA_ARGS.push(extra[0], String(v))
}
const QUEUE_LOG = resolve(OUT, "ab-queue.jsonl")
mkdirSync(OUT, { recursive: true })
mkdirSync(LOG_DIR, { recursive: true })

// ---------- JSONL-лог ----------
function qlog(experiment, event, detail) {
  const rec = { at: new Date().toISOString(), experiment, event, detail: detail ?? "" }
  const line = JSON.stringify(rec) + "\n"
  appendFileSync(QUEUE_LOG, line)
  console.log(`[${rec.at}] ${experiment}: ${event}${detail ? " — " + detail : ""}`)
}

// ---------- результат эксперимента ----------
function resultPath(x) {
  // у X9-экспериментов файл называется X9.result.json (имя эксперимента, не каталога)
  const inner = x.startsWith("X9") ? "X9" : x
  return resolve(OUT, x, `${inner}.result.json`)
}
function isDone(x) { return existsSync(resultPath(x)) }

// ---------- полосы: сколько экспериментов гонять одновременно ----------
function detectLanes() {
  const asked = Number(option("--lanes", 0)) || 0
  let byConfig = 0
  // минимум maxConcurrent по провайдерам, реально используемым конфигами очереди
  const providerIds = new Set()
  for (const x of EXPERIMENTS) {
    try {
      const cfg = JSON.parse(readFileSync(configFor(x), "utf8"))
      for (const p of cfg.providers ?? []) if (p?.id) providerIds.add(String(p.id))
      if (cfg.providerId) providerIds.add(String(cfg.providerId))
    } catch {}
  }
  try {
    const prov = JSON.parse(readFileSync(resolve(ROOT, "llm-providers.json"), "utf8"))
    const arr = Array.isArray(prov) ? prov : (prov.providers ?? [])
    const conc = arr.filter(p => p && p.enabled !== false && providerIds.has(String(p.id)))
      .map(p => p.limits?.maxConcurrent ?? p.maxConcurrent ?? null).filter(Number.isFinite)
    byConfig = conc.length ? Math.max(1, Math.min(...conc)) : 1
  } catch { byConfig = 1 }
  const lanes = asked > 0 ? Math.min(asked, byConfig) : byConfig
  return { lanes, byConfig }
}
const { lanes, byConfig } = detectLanes()

// ---------- хаб ----------
async function hubHealthy() {
  try {
    const res = await fetch(`${HUB_URL}/api/agent/projects`, { signal: AbortSignal.timeout(10_000) })
    return res.ok
  } catch { return false }
}
let hubChild = null
async function ensureHub() {
  if (await hubHealthy()) return true
  if (!MANAGE_HUB) {
    qlog("queue", "hub-unavailable", `${HUB_URL} недоступен; запустите хаб (pnpm start) или передайте --manage-hub`)
    return false
  }
  // перезапускаем только хаб, запущенный этой очередью (по сохранённому PID)
  const pidFile = resolve(OUT, ".queue-hub.pid")
  if (existsSync(pidFile)) {
    const oldPid = Number(readFileSync(pidFile, "utf8"))
    if (Number.isFinite(oldPid)) {
      try { process.kill(oldPid, 0); process.kill(oldPid, "SIGTERM") } catch {}
    }
  }
  qlog("queue", "hub-start", "pnpm start (manage-hub)")
  hubChild = spawn(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["start"], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: false, shell: process.platform === "win32",
  })
  hubChild.stdout?.on("data", () => {})
  hubChild.stderr?.on("data", () => {})
  writeFileSync(pidFile, String(hubChild.pid ?? ""))
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 10_000))
    if (await hubHealthy()) { qlog("queue", "hub-up", HUB_URL); return true }
  }
  qlog("queue", "hub-start-failed", "хаб не поднялся за 300 с")
  return false
}

// ---------- запуск одного эксперимента ----------
function configFor(x) { return resolve(ROOT, "bench", `arch7-ab.config.${x}.json`) }
function runExperiment(x) {
  return new Promise(resolveP => {
    const cfg = configFor(x)
    if (!existsSync(cfg)) { qlog(x, "config-missing", cfg); return resolveP(1) }
    const outDir = resolve(OUT, x)
    mkdirSync(outDir, { recursive: true })
    const logFile = resolve(LOG_DIR, `s21-queue-${x}.log`)
    const args = ["scripts/arch7-live-ab.mjs", "--config", cfg, "--experiment", x, "--output", outDir, ...EXTRA_ARGS]
    // докат, если есть runs.json прошлой попытки, а result.json нет
    if (!isDone(x) && existsSync(resolve(outDir, `${x.startsWith("X9") ? "X9" : x}.runs.json`))) args.push("--resume", outDir)
    qlog(x, "start", `node ${args.join(" ")} → ${logFile}`)
    const t0 = Date.now()
    const out = openSync(logFile, "a")
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", out, out] })
    child.on("close", (code) => {
      closeSync(out)
      qlog(x, code === 0 ? "done" : "failed", `exit ${code}, ${Math.round((Date.now() - t0) / 1000)}s`)
      resolveP(code ?? 1)
    })
  })
}

// ---------- планировщик: полосы ----------
async function main() {
  qlog("queue", "start", `experiments=${EXPERIMENTS.join(",")} lanes=${lanes} (maxConactive из llm-providers.json: ${byConfig}) out=${OUT}`)
  if (!(await ensureHub())) process.exit(3)
  const pending = EXPERIMENTS.filter(x => {
    if (isDone(x)) { qlog(x, "skip", `${resultPath(x)} уже есть`); return false }
    return true
  })
  const running = new Set()
  const results = {}
  while (pending.length || running.size) {
    while (running.size < lanes && pending.length) {
      const x = pending.shift()
      running.add(x)
      runExperiment(x).then(code => { results[x] = code; running.delete(x) })
    }
    await new Promise(r => setTimeout(r, 15_000))
    // вахтенная проверка хаба: если упал и мы им не управляем — остановка
    if (!(await hubHealthy()) && !MANAGE_HUB) {
      qlog("queue", "hub-lost", `${HUB_URL} недоступен; остановка очереди (не убиваю чужие процессы)`)
      process.exit(4)
    }
  }
  const failed = Object.entries(results).filter(([, c]) => c !== 0).map(([x]) => x)
  qlog("queue", "finish", failed.length ? `с ошибками: ${failed.join(",")}` : "все эксперименты завершены")
  process.exit(failed.length ? 5 : 0)
}
main().catch(e => { qlog("queue", "error", String(e?.stack ?? e)); process.exit(1) })
