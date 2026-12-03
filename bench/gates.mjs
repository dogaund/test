// Ворота приёмки ТЗ + матрица Q против E-lazy (правки ревью tz13-c3, п.5).
//
// Запускается против ЖИВОГО хаба (report-work/start-hub.sh). Каждый прогон:
// фикстура задачи → временный git-репозиторий → bench/hub-agent.mjs (HTTP API
// хаба, тот же адаптер, что у bench/run.mjs) → внешняя проверка verify.sh.
// Результаты ДОПИСЫВАЮТСЯ в jsonl, повторы (task,mode,rep) пропускаются при
// --resume: драйвер можно перезапускать (перезапуск хаба между вызовами
// допустим), пока набор не наберётся целиком.
//
// Состав:
//  - ворота: G2 short-1 Q (успех, ≤6 запросов, ≤40000 входных токенов — порог
//    возвращён к 40 тыс. после ленивой выдачи, правка ревью п.4),
//    G3 short-1 E + short-2 Q/E (успех, в E нет budget/recovery-stuck),
//    G4 long-1 Q — СЕРИЯ прогонов: медиана входных ≤150000 и успехов ≥2/3
//    (реформа c11 по решению владельца: серия c10 показала, что «1 прогон
//    ≤150k» — лотерея с проходом ~25% при медиане 170k; медиана серии —
//    статистически устойчивая формулировка);
//  - матрица: short-1, short-2, long-1, long-2, long-3 × {quality, economy}
//    × 3 повтора (по ревью: при эффекте −50 % трёх повторов хватает).
//
// Использование:
//   node bench/gates.mjs --hub http://127.0.0.1:3100 --model nvidia/google/gemma-4-31b-it \
//        --state reports/gates-lazy-runs.jsonl --budget-ms 420000 [--resume] [--suite gates|matrix|all] \
//        [--g4-reps 5] [--report-only]
// --report-only: без хаба и без новых прогонов — пересобрать сводку (в т.ч.
//   реформированный вердикт G4-медианы) по уже накопленному state-файлу.

import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { fixtureCommit, materializeFixture, taskPrompt, taskDefinitions } from "./fixtures.mjs"
import { runPreflight } from "./preflight.mjs"
import { taskNeedsBash } from "./preflight-lib.mjs"

const root = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }

const HUB = option("--hub", process.env.MCP_BENCH_HUB_URL ?? "http://127.0.0.1:3100")
const MODEL = option("--model", "nvidia/google/gemma-4-31b-it")
const STATE = option("--state", path.join(root, "../reports/gates-lazy-runs.jsonl"))
const BUDGET_MS = Number(option("--budget-ms", "420000"))
const GAP_MS = Number(option("--gap-ms", "8000"))
const SUITE = option("--suite", "all")
// Ревью c4 (порядок 6): фильтр по задачам — например --task loop-1,loop-2 —
// чтобы прогонять новые задачи отдельно от полной матрицы.
const TASK_FILTER = option("--task", "")
// ТЗ-5 (c10): фильтр по режиму — например --mode quality — чтобы гонять серию
// G4 (long-1 Q) без оплаты парной economy-серии; матрица остаётся полной.
const MODE_FILTER = option("--mode", "")
// --reps N: переопределить число повторов (ревю c4: матрица с n ≥ 5).
const REPS_OVERRIDE = Number(option("--reps", "0"))
// ТЗ-5 (c11, реформа G4): размер серии G4 (long-1 Q) для вердикта по медиане.
const G4_REPS = Number(option("--g4-reps", "5"))
// --report-only: только пересобрать сводку по накопленным прогонам.
const reportOnly = args.includes("--report-only")
const resume = args.includes("--resume")

const byId = new Map(taskDefinitions.map(t => [t.id, t]))
const GATES_PLAN = [
  { task: "short-1", mode: "quality", reps: 1 },
  { task: "short-1", mode: "economy", reps: 1 },
  { task: "short-2", mode: "quality", reps: 1 },
  { task: "short-2", mode: "economy", reps: 1 },
  // Реформа c11: G4 — серия из G4_REPS прогонов (вердикт по медиане).
  { task: "long-1", mode: "quality", reps: G4_REPS },
]
// ТЗ-3 (D.3): cmd-1 — контрольная задача bash-filter ↔ context__recall.
const MATRIX_PLAN = ["short-1", "short-2", "long-1", "long-2", "long-3", "loop-1", "cmd-1"].flatMap(task => [
  { task, mode: "quality", reps: 3 },
  { task, mode: "economy", reps: 3 },
])

function planned() {
  if (SUITE === "gates") return GATES_PLAN
  if (SUITE === "matrix") return MATRIX_PLAN
  let merged = [...GATES_PLAN, ...MATRIX_PLAN]
  if (MODE_FILTER) merged = merged.filter(item => item.mode === MODE_FILTER)
  if (SUITE === "task" || TASK_FILTER) {
    const wanted = new Set(TASK_FILTER.split(",").map(s => s.trim()).filter(Boolean))
    // уникальные пары задача×режим с суммарным числом повторов из матрицы
    const plan = new Map()
    for (const item of merged) {
      if (!wanted.has(item.task)) continue
      const key = `${item.task}|${item.mode}`
      const existing = plan.get(key)
      if (existing) existing.reps = Math.max(existing.reps, item.reps)
      else plan.set(key, { ...item })
    }
    return [...plan.values()].map(item => REPS_OVERRIDE > 0 ? { ...item, reps: REPS_OVERRIDE } : item)
  }
  return merged.map(item => REPS_OVERRIDE > 0 ? { ...item, reps: REPS_OVERRIDE } : item)
}

function loadDone() {
  const done = new Set()
  if (resume && existsSync(STATE)) {
    for (const line of readFileSync(STATE, "utf8").split("\n")) {
      if (!line.trim()) continue
      try { const r = JSON.parse(line); done.add(`${r.task}|${r.mode}|${r.rep}`) } catch { /* битая строка — пропускаем */ }
    }
  }
  return done
}

function execute(command, cwd, env = {}, timeout = 60_000) {
  return new Promise(resolve => {
    const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })
    let stdout = "", stderr = "", timedOut = false
    const timer = setTimeout(() => { timedOut = true; try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL") } catch {} }, timeout)
    child.stdout.on("data", data => { if (stdout.length < 20_000_000) stdout += data.toString() })
    child.stderr.on("data", data => { if (stderr.length < 2_000_000) stderr += data.toString() })
    child.on("error", error => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: error.message, timedOut }) })
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }) })
  })
}

const gitEnv = { GIT_AUTHOR_NAME: "MCP Bench", GIT_AUTHOR_EMAIL: "bench@example.invalid", GIT_AUTHOR_DATE: "1704067200 +0000", GIT_COMMITTER_NAME: "MCP Bench", GIT_COMMITTER_EMAIL: "bench@example.invalid", GIT_COMMITTER_DATE: "1704067200 +0000" }

async function runOne(taskId, mode, rep) {
  const task = byId.get(taskId)
  if (!task) throw new Error(`Задача не найдена: ${taskId}`)
  const workspace = mkdtempSync(path.join(tmpdir(), "mcp-gates-")), runId = randomUUID()
  materializeFixture(task, workspace)
  for (const cmd of [["git", "-c", "init.defaultBranch=main", "init", "--quiet"], ["git", "add", "."], ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "commit", "--no-verify", "-qm", "benchmark fixture"]]) {
    const r = await execute(cmd, workspace, gitEnv)
    if (r.code !== 0) throw new Error(`git: ${r.stderr}`)
  }
  const head = await execute(["git", "rev-parse", "HEAD"], workspace)
  if (head.stdout.trim() !== fixtureCommit(task)) throw new Error("Фикстура не совпала с фиксированным коммитом")

  const started = Date.now()
  const metricsFile = path.join(workspace, `${runId}.metrics.json`)
  const adapter = await execute(
    ["node", path.join(root, "hub-agent.mjs")], workspace,
    {
      MCP_BENCH_HUB_URL: HUB, MCP_BENCH_MODE: mode, MCP_BENCH_WORKSPACE: workspace,
      MCP_BENCH_PROMPT: taskPrompt(task), MCP_BENCH_MODEL: MODEL, MCP_BENCH_RUN_ID: runId,
      MCP_BENCH_METRICS_FILE: metricsFile, MCP_BENCH_MAX_ITERATIONS: String(task.maxIterations),
      MCP_BENCH_DEADLINE: String(started + task.timeoutSeconds * 1000),
    },
    task.timeoutSeconds * 1000 + 30_000,
  )
  let metrics = null
  try { metrics = JSON.parse(readFileSync(metricsFile, "utf8")) } catch { /* адаптер не дописал метрики */ }
  if (!metrics) {
    for (const line of adapter.stdout.split("\n").reverse()) {
      try { const parsed = JSON.parse(line); if (parsed?.type === "metrics") { metrics = parsed.metrics; break } } catch { /* не json-строка */ }
    }
  }
  const verify = await execute(["sh", path.join(root, "tasks", task.id, "verify.sh"), workspace], workspace, {}, 60_000)
  const success = verify.code === 0 && adapter.code === 0 && !adapter.timedOut
  const record = {
    runId, task: task.id, mode, rep, success, timedOut: adapter.timedOut,
    verifyExitCode: verify.code, agentExitCode: adapter.code,
    endReason: metrics?.endReason ?? null, failure: metrics?.failure ?? (adapter.code !== 0 ? adapter.stderr.slice(-400) : null),
    durationMs: Date.now() - started,
    inputTokens: metrics?.inputTokens ?? null, outputTokens: metrics?.outputTokens ?? null,
    cacheReadInputTokens: metrics?.cacheReadInputTokens ?? null,
    iterations: metrics?.iterations ?? null, toolCalls: metrics?.toolCalls ?? null,
    requestComposition: metrics?.requestComposition ?? null,
    toolNames: metrics?.toolNames ?? null,
  }
  appendFileSync(STATE, JSON.stringify(record) + "\n")
  rmSync(workspace, { recursive: true, force: true })
  return record
}

function readAllRuns() {
  if (!existsSync(STATE)) return []
  return readFileSync(STATE, "utf8").split("\n").filter(l => l.trim()).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

function pick(task, mode, rep = 0) { return readAllRuns().find(r => r.task === task && r.mode === mode && r.rep === rep) ?? null }

function gateG2() {
  const r = pick("short-1", "quality")
  if (!r) return { gate: "short-1, Q, 1 прогон: успех, ≤6 запросов, ≤40000 входных токенов", passed: null, note: "нет данных" }
  const requestsOk = typeof r.iterations === "number" && r.iterations <= 6
  const tokensOk = typeof r.inputTokens === "number" && r.inputTokens <= 40_000
  return {
    gate: "short-1, Q, 1 прогон: успех, ≤6 запросов, ≤40000 входных токенов (порог возвращён с 90 тыс. после ленивой выдачи)",
    passed: r.success && requestsOk && tokensOk,
    criteria: { success: r.success, requests_ok: requestsOk, inputTokens_ok: tokensOk },
    run: r,
  }
}
function gateG3() {
  const s1e = pick("short-1", "economy"), s2q = pick("short-2", "quality"), s2e = pick("short-2", "economy")
  if (!s1e || !s2q || !s2e) return { gate: "short-1 E, short-2 E, short-2 Q: оба Q успешны, в E нет budget/recovery-stuck", passed: null, note: "нет данных" }
  const noStuck = [s1e, s2e].every(r => r.endReason !== "budget" && r.endReason !== "recovery-stuck")
  return {
    gate: "short-1 E, short-2 E, short-2 Q: оба Q успешны, в E нет budget/recovery-stuck",
    passed: s1e.success && s2q.success && s2e.success && noStuck,
    criteria: { short1_E: s1e.success, short2_Q: s2q.success, short2_E: s2e.success, no_budget_or_stuck_in_E: noStuck },
    runs: [s1e, s2q, s2e],
  }
}
function gateG4() {
  // ТЗ-5 (c11, реформа G4 по решению владельца): ворота — МЕДИАНА серии
  // long-1 Q, а не одиночный прогон. Серия c10 (8 повторов + 2 контрольных)
  // показала: «1 прогон ≤150k» проходят ~25% прогонов при медиане 170k —
  // ворота в старой формулировке были лотереей удачного хвоста (проход c9
  // 98 512 был им и оказался). Устойчивая формулировка: медиана серии ≤150k
  // И успехов (verify+final) ≥ 2/3 прогонов — устойчивость и к удаче, и к
  // марафонским хвостам (688k на 37 итерациях не роняют медиану, но роняют
  // среднее, поэтому именно медиана, а не среднее).
  const runs = readAllRuns().filter(r => r.task === "long-1" && r.mode === "quality")
  const tokens = runs.map(r => r.inputTokens).filter(v => typeof v === "number")
  const sorted = [...tokens].sort((a, b) => a - b)
  const median = sorted.length
    ? sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
    : null
  const successes = runs.filter(r => r.success).length
  const requiredSuccesses = Math.max(1, Math.ceil(G4_REPS * 2 / 3))
  // c12: хвостовые метрики — наблюдаемость марафонских прогонов (дисциплина
  // marathonHint в продукте нацелена именно на них). Вердикт ворот НЕ зависит
  // от хвостов (медиана устойчива), но стоимость/латентность хвостов обязана
  // быть видна в отчёте: 688k на 37 итерациях проходят ворота по медиане и
  // остаются проблемой стоимости.
  const iters = runs.map(r => r.iterations).filter(v => typeof v === "number")
  const sortedIters = [...iters].sort((a, b) => a - b)
  const maxIterations = sortedIters.length ? sortedIters[sortedIters.length - 1] : null
  const marathonRuns = iters.filter(v => v > 25).length
  const meanTokens = tokens.length ? Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length) : null
  const gate = `long-1, Q, серия ≥${G4_REPS} прогонов: медиана входных ≤150000, успехов ≥2/3 (${requiredSuccesses} из ${G4_REPS})`
  if (!runs.length) return { gate, passed: null, note: "нет данных" }
  if (runs.length < G4_REPS) {
    return { gate, passed: null, note: `серия не набрана: ${runs.length}/${G4_REPS} прогонов`, partial: { runs: runs.length, successes, medianInputTokens: median, maxIterations, marathonRunsOver25: marathonRuns } }
  }
  return {
    gate,
    passed: median !== null && median <= 150_000 && successes >= requiredSuccesses,
    criteria: {
      runs: runs.length,
      successes,
      successShare: Math.round((successes / runs.length) * 100) / 100,
      medianInputTokens: median,
      median_ok: median !== null && median <= 150_000,
      successes_ok: successes >= requiredSuccesses,
      meanInputTokens: meanTokens,
      maxInputTokens: tokens.length ? Math.max(...tokens) : null,
      maxIterations,
      marathonRunsOver25: marathonRuns,
    },
    note: marathonRuns > 0
      ? `марафонские хвосты: ${marathonRuns} прогон(ов) > 25 итераций (макс. ${maxIterations}) — цель дисциплины c12; медиану не роняют, но тянут среднее (${meanTokens}) и стоимость`
      : `марафонских хвостов нет (макс. ${maxIterations} итераций); среднее ${meanTokens}`,
    runs: runs.map(r => ({ rep: r.rep, success: r.success, inputTokens: r.inputTokens, iterations: r.iterations, endReason: r.endReason })),
  }
}

function matrixSummary() {
  const rows = []
  // Ревью c4 (P2): доля endReason ≠ final — ложные остановки видны отдельной
  // метрикой, а не растворяются в «успехах по входу».
  for (const task of ["short-1", "short-2", "long-1", "long-2", "long-3", "loop-1"]) {
    for (const mode of ["quality", "economy"]) {
      const runs = readAllRuns().filter(r => r.task === task && r.mode === mode)
      const done = runs.length
      const successes = runs.filter(r => r.success)
      const tokens = successes.map(r => r.inputTokens).filter(v => typeof v === "number")
      const mean = tokens.length ? Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length) : null
      const endReasonCounts = {}
      for (const r of runs) if (r.endReason) endReasonCounts[r.endReason] = (endReasonCounts[r.endReason] ?? 0) + 1
      const nonFinal = runs.filter(r => r.endReason && r.endReason !== "final").length
      rows.push({ task, mode, runs: done, successRate: done ? successes.length / done : null, meanInputTokensOnSuccess: mean, endReasons: endReasonCounts, nonFinalShare: done ? nonFinal / done : null })
    }
  }
  return rows
}

async function main() {
  mkdirSync(path.dirname(STATE), { recursive: true })
  // Объявлено ДО report-only-выхода: finish() ссылается на счётчик, а ранний
  // выход происходил до инициализации (TDZ).
  let executed = 0
  // --report-only: хаб не нужен, новые прогоны не запускаются — только
  // пересборка сводки (реформированный вердикт G4 по накопленной серии).
  if (reportOnly) {
    finish()
    return
  }
  // ТЗ-3 (C1, дефект D-04/bench): префлайт ДО старта серии — первая задача
  // каждого типа из плана (loop-1 проверяет живой run_command). Отказ —
  // немедленный выход с кодом 1, не тратим квоту и токены NVIDIA. Именно
  // отсутствие этой проверки в цикле 6 позволило прогнать loop-1 десять раз
  // с выключенной консолью и списать провал на модель.
  {
    const preflightChecked = new Set()
    for (const { task } of planned()) {
      const definition = byId.get(task)
      const type = definition?.group ?? String(task).split("-")[0]
      if (preflightChecked.has(type)) continue
      preflightChecked.add(type)
      const pre = await runPreflight({ model: MODEL, taskId: task, baseUrl: HUB })
      if (!pre.ok) {
        console.error(JSON.stringify({ type: "preflight", task, ok: false, failures: pre.failures }))
        console.error(`preflight: ОТКАЗ по задаче ${task} — серия не запущена:`)
        for (const f of pre.failures) console.error(`  [${f.code}] ${f.message}`)
        process.exit(1)
      }
      console.log(JSON.stringify({ type: "preflight", task, ok: true, needsBash: taskNeedsBash(definition), unresolvedActions: pre.facts.unresolvedActions, bashTool: pre.facts.bashTool?.ok ?? null, applyPatch: pre.facts.applyPatch }))
    }
  }
  const done = loadDone()
  const deadline = Date.now() + BUDGET_MS
  for (const { task, mode, reps } of planned()) {
    for (let rep = 0; rep < reps; rep++) {
      const key = `${task}|${mode}|${rep}`
      if (done.has(key)) continue
      if (Date.now() > deadline) { console.log(JSON.stringify({ type: "budget-exhausted", executed })); finish(); return }
      if (executed && GAP_MS) await new Promise(r => setTimeout(r, GAP_MS))
      try {
        const record = await runOne(task, mode, rep)
        executed++
        console.log(JSON.stringify({ type: "run", task, mode, rep, success: record.success, inputTokens: record.inputTokens, iterations: record.iterations, endReason: record.endReason, durationMs: record.durationMs }))
      } catch (error) {
        console.log(JSON.stringify({ type: "error", task, mode, rep, error: String(error).slice(0, 300) }))
      }
    }
  }
  finish()
  function finish() {
    const gates = { model: MODEL, hub: HUB, finishedAt: new Date().toISOString(), G2: gateG2(), G3: gateG3(), G4: gateG4() }
    const out = STATE.replace(/\.jsonl$/, "") + ".summary.json"
    writeFileSync(out, JSON.stringify({ gates, matrix: matrixSummary() }, null, 1))
    console.log(JSON.stringify({ type: "summary", file: out, gatesPassed: [gates.G2.passed, gates.G3.passed, gates.G4.passed], executed }))
  }
}

await main()
