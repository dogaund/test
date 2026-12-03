#!/usr/bin/env node
/**
 * ТЗ-АРХ-1 (Этап 6.2) / ТЗ-АРХ-2 (§5.1) / ТЗ-АРХ-3 (§3.2.3): архитектурные
 * гарды — статические инварианты целевой структуры. Запускается в
 * `pnpm guard` / `pnpm build`.
 *
 * Правила ТЗ-АРХ-3 (R1–R7, 0 обходов):
 *  R1-chat-writes        — запрет saveChat( / persistChatToDisk( /
 *                          writeChatData( в lib/ и app/ вне белого списка
 *                          (chat-repository, chat-storage, state-backup и
 *                          конкретные функции store.ts: persistChatToDisk +
 *                          createChat). store.ts БОЛЬШЕ не в списке целиком.
 *  R2-splice             — запрет ЛЮБОГО `.splice(` в session.ts и worker.ts
 *                          (не только messages.splice).
 *  R3-policy             — ContextPolicy( только в context-policy.ts,
 *                          core/context-engine.ts, request-preview.ts,
 *                          context-recall.ts.
 *  R4-manager-paths      — запрет fs.statSync(path.resolve( в частях хаба (бывший manager.ts).
 *  R5-line-limit         — жёсткие лимиты строк + плотность (запрет
 *                          искусственной «укладки в одну строку»: >15% строк
 *                          длиннее 220 символов в core/*.ts).
 *  R6-last-user-selector — запрет .lastIndexOf("user") в agent/**.
 *  R7-single-loop-guard  — observeCall( только в core/tool-executor.ts,
 *                          и там РОВНО один вызов.
 *
 * ARCH5 (§3.5):
 *  R8-no-scattered-config — запрет readSettings( / experimentEnabled( в ядре
 *                          хода (turn-engine, tool-executor, persist-fsm,
 *                          goal-decision, goal-lifecycle-fsm и соседи):
 *                          все параметры приходят через TurnConfig.
 *  R9-single-runtime     — воркер (delegate/worker*.ts) и TurnStepEngine
 *                          исполняют итерации через общий runStepLoop
 *                          (core/step-kernel); в воркере и профиле worker
 *                          движка (core/context-engine-worker.ts) запрещены
 *                          прямые compactPhysically( / serverCompaction(
 *                          (компакция — общими стадиями ContextEngine) и
 *                          client.complete( (сеть — только completeWithAdmission).
 *  R10-transcript-ssot / R11-single-range-parser / R12-no-legacy-in-core —
 *                          AST-гарды (прежние номера R8–R10 сдвинуты).
 *  R13-structural-pins   — структурные решения, прежде закреплённые
 *                          source-grep тестами (ARCH5 §4.1): область запрета
 *                          консоли (manager.ts без classifyToolSafety, воркер —
 *                          через filterWriteToolsForWorker), журнал isError в
 *                          стадии post конвейера, показ lastError в server-card.tsx.
 *  R14-test-harness      — тесты создают AgentSessionService только через
 *                          tests/helpers/session-harness (dispose + без
 *                          таймеров планировщика и прогрева индекса, §4.3).
 *  ARCH6 (§4.5, §4.2):
 *  R8+-single-settings-reader — readSettings(/readConfig(/experimentEnabled( в
 *                          agent/** и delegate/worker* — только
 *                          core/policy/settings-snapshot.ts; ядро хода и воркер
 *                          (кроме конструктора) не читают даже снимок.
 *  R16b-goal-ssot        — (ARCH7 §8.4: был второй «R16») легаси-поля цели (goalDecision/continuation/persist*)
 *                          вне core/goal запрещены; запись chat.goal/phase —
 *                          только машиной цели (и частями владения репозитория).
 *  R16-mode-in-policy    — хранимые флаги режима (planMode/persistMode/
 *                          tokenEconomy), литералы "economy"/"quality" и
 *                          сравнения осей — только core/policy (типы и слой
 *                          хранения — исключение); ядро читает поля политики.
 *  R15-worker-sources    — WORKER_SOURCES в code-index/worker-host.ts равен
 *                          замыканию значимых (не type-only) относительных
 *                          импортов worker-entry.ts: модуль, вынесенный при
 *                          распиле и не попавший в список, роняет воркер
 *                          индекса «Cannot find module» (тихий fallback).
 *  ARCH7 (§5, §8.4): R8+ (в), R8+-hub-port, R24–R27, R30–R33 — scripts/guards/arch7.mjs
 *                          (негативный контроль — scripts/guards/negative-control.mjs).
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = rel => fs.readFileSync(path.join(root, rel), "utf8")
const exists = rel => fs.existsSync(path.join(root, rel))

const violations = []
const warnings = []
const note = (rule, file, line, message) => violations.push(`[${rule}] ${file}:${line}: ${message}`)
const isComment = line => /^\s*(\/\/|\*|\/\*)/.test(line)

function walk(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next" || entry.name === ".git" || entry.name === ".cache") continue
      walk(full, acc)
    } else if (/\.(ts|tsx)$/.test(entry.name)) acc.push(full)
  }
  return acc
}

const libFiles = walk(path.join(root, "lib"))
const appFiles = walk(path.join(root, "app"))
const rel = file => path.relative(root, file).replaceAll(path.sep, "/")

/* --- R1: единая точка записи чата (Столп 5, A-07; ТЗ-АРХ-3 §3.2.3) ------- */
const R1_WRITE_ALLOWED = new Set([
  "lib/mcp-hub/agent/core/chat-repository.ts",
  "lib/mcp-hub/agent/chat-storage.ts",
  "lib/mcp-hub/state-backup.ts",
])
for (const file of [...libFiles, ...appFiles]) {
  const r = rel(file)
  if (R1_WRITE_ALLOWED.has(r)) continue
  const lines = read(r).split("\n")
  const writeChatDataLines = []
  lines.forEach((line, i) => {
    if (isComment(line)) return
    if (/\bsaveChat\s*\(/.test(line)) note("R1-chat-writes", r, i + 1, "прямая запись чата saveChat( вне ChatRepository (Столп 5, A-07)")
    if (/\bpersistChatToDisk\s*\(/.test(line) && r !== "lib/mcp-hub/agent/store.ts") note("R1-chat-writes", r, i + 1, "persistChatToDisk( вне хранилища/репозитория (ТЗ-АРХ-3 §3.2.3)")
    if (/\bwriteChatData\s*\(/.test(line)) writeChatDataLines.push(i + 1)
  })
  // store.ts: writeChatData разрешён ТОЛЬКО внутри определения persistChatToDisk
  // (единственная внутренняя точка записи) — ровно одно вхождение.
  if (r === "lib/mcp-hub/agent/store.ts") {
    if (writeChatDataLines.length > 1) note("R1-chat-writes", r, writeChatDataLines[1], `writeChatData( вне persistChatToDisk: найдено ${writeChatDataLines.length} вхождений (допустимо 1)`)
  } else {
    for (const lineNo of writeChatDataLines) note("R1-chat-writes", r, lineNo, "прямая запись чата writeChatData( вне хранилища (Столп 5, A-07)")
  }
}

/* --- R2: любые .splice( в оркестрах (Столп 1, A-01) ---------------------- */
for (const target of ["lib/mcp-hub/agent/session.ts", "lib/mcp-hub/delegate/worker.ts", "lib/mcp-hub/agent/core/context-engine-worker.ts", "lib/mcp-hub/delegate/worker-tools.ts", "lib/mcp-hub/delegate/worker-report.ts", "lib/mcp-hub/agent/core/turn-engine.ts", "lib/mcp-hub/agent/core/turn-init.ts", "lib/mcp-hub/agent/core/turn-completion.ts"]) {
  if (!exists(target)) continue
  read(target).split("\n").forEach((line, i) => {
    if (/\.splice\s*\(/.test(line) && !isComment(line)) {
      note("R2-splice", target, i + 1, "прямая мутация .splice( — только через TurnTranscript (Столп 1, A-01)")
    }
  })
}

/* --- R3: единый контур расчёта политики (§3.4) ---------------------------- */
const POLICY_ALLOWED = new Set([
  "lib/mcp-hub/agent/context-policy.ts",
  "lib/mcp-hub/agent/core/context-engine.ts",
  "lib/mcp-hub/agent/request-preview.ts",
  "lib/mcp-hub/agent/context-recall.ts",
])
for (const file of libFiles) {
  const r = rel(file)
  if (POLICY_ALLOWED.has(r)) continue
  read(r).split("\n").forEach((line, i) => {
    if (/\bContextPolicy\s*\(/.test(line) && !isComment(line) && !/\b(type|interface|declare)\b/.test(line)) {
      note("R3-policy", r, i + 1, "вызов ContextPolicy вне единого контура расчёта политики (§3.4; канал — computeContextPolicy в core/context-engine)")
    }
  })
}

/* --- R4: канонические пути в частях хаба (Столп 6, A-10; ARCH7 7.5 — бывший manager.ts) */
/** Части хаба после разделения McpHubManager (ARCH7 §2.5, этап 7.5). */
const HUB_PARTS = ["lib/mcp-hub/hub.ts", "lib/mcp-hub/hub-core.ts", "lib/mcp-hub/server-lifecycle.ts", "lib/mcp-hub/server-health.ts",
  "lib/mcp-hub/tool-directory.ts", "lib/mcp-hub/hub-snapshot.ts", "lib/mcp-hub/hub-builtin-tools.ts", "lib/mcp-hub/hub-sources.ts",
  "lib/mcp-hub/hub-delegation.ts", "lib/mcp-hub/hub-result-shaping.ts", "lib/mcp-hub/hub-settings-reactions.ts", "lib/mcp-hub/hub-presets.ts",
  "lib/mcp-hub/hub-pipeline-port.ts", "lib/mcp-hub/search/tool-search.ts", "lib/mcp-hub/manager.ts"]
for (const part of HUB_PARTS.filter(exists)) {
  read(part).split("\n").forEach((line, i) => {
    if (/fs\.statSync\s*\(\s*path\.resolve\s*\(/.test(line)) {
      note("R4-manager-paths", part, i + 1, "statSync(path.resolve(...)) без projectRoot — использовать канонический слой code-index (Столп 6, A-10)")
    }
  })
}

/* --- R5: лимиты строк + плотность (бюджет §4.1 / ТЗ-АРХ-3 KPI §3.0) ------ */
/* ТЗ-АРХ-4-АУДИТ (§10.2 «Помимо матрицы»): строковый KPI уступает место
 * исполнимым инвариантам; бюджеты строк остаются guard-ом от деградации, но
 * пересчитаны после ОБЯЗАТЕЛЬНЫХ правок реестра дефектов (P0-01…P0-05,
 * P1-01…P1-11): доказательная приёмка, admission бюджета, веб-гейты,
 * компенсация пинков и статусы покрытия индекса не помещаются в прежние
 * границы без вырезания функциональности. Новые лимиты — жёсткие потолки
 * фактического объёма после правок + небольшой резерв; превышение — нарушение.
 * session-utils.ts остался в прежнем бюджете 1100 (вынос web-gates в core). */
/* ARCH5 (§3.5): целевые бюджеты модулей после выноса ядра хода в
 * core/turn-engine.ts (TurnStepEngine) и межходового автомата в
 * core/goal-lifecycle-fsm.ts. Файлы со своим бюджетом исключаются из
 * общего правила каталога (R5_DIRS) — их потолок задан здесь. */
const LINE_LIMITS = [
  { file: "lib/mcp-hub/agent/core/context-engine.ts", hard: 450, warn: null },
  { file: "lib/mcp-hub/agent/core/chat-repository.ts", hard: 220, warn: null },
  { file: "lib/mcp-hub/agent/session.ts", hard: 900, warn: 850 },
  { file: "lib/mcp-hub/agent/session-utils.ts", hard: 600, warn: 550 },
  { file: "lib/mcp-hub/agent/core/turn-engine.ts", hard: 650, warn: null },
  /* ARCH6 §3: единственная машина цели (межходовые + внутриходовые переходы). */
  { file: "lib/mcp-hub/agent/core/goal/machine.ts", hard: 450, warn: null },
  { file: "lib/mcp-hub/agent/core/tool-executor.ts", hard: 550, warn: null },
  { file: "lib/mcp-hub/code-index/service.ts", hard: 800, warn: null },
  /* ARCH5 §3.3.2: воркер — адаптер роли «subagent» над общим step-kernel;
   * фазы — delegate/worker-{tools,report}.ts, контекст — ContextEngine
   * (core/context-engine-worker.ts, ARCH7 7.3). */
  { file: "lib/mcp-hub/delegate/worker.ts", hard: 500, warn: null },
  /* ARCH7 §8.2, этап 7.8: делегирование разобрано на части — DelegateService
   * (фасад и состояние) + delegate/service-{quotas,pool,probes,outcome,escalation,run}.ts,
   * PoolRotator + delegate/rotation-{model,quota,block,select,outcome,persist}.ts.
   * Потолки — из критерия готовности 7.8. */
  { file: "lib/mcp-hub/delegate/service.ts", hard: 2500, warn: null },
  { file: "lib/mcp-hub/delegate/rotation.ts", hard: 2000, warn: null },
  { file: "lib/mcp-hub/agent/core/step-kernel.ts", hard: 150, warn: null },
]
const OWN_BUDGET = new Set(LINE_LIMITS.map(limit => limit.file))
for (const { file: target, hard, warn } of LINE_LIMITS) {
  if (!exists(target)) continue
  const lines = read(target).split("\n").length
  if (lines > hard) note("R5-line-limit", target, lines, `модуль ${lines} строк > жёсткого лимита ${hard} (ARCH5 §3.5)`)
  else if (warn !== null && lines > warn) warnings.push(`[R5-line-limit] ${target}: ${lines} строк > ${warn} (предупреждение)`)
}
const DENSITY_LIMIT_PCT = 15
const DENSITY_CHAR = 220
// ТЗ-АРХ-3 §3.2.3: agent/core/*.ts — жёстко ≤ 700 (warn > 550, плотность);
// code-index/*.ts — жёстко ≤ 1000 (warn > 700).
/* code-index: 1000 → 1060 — статусы покрытия/поколения dirty-эпохи/tombstone
 * непарсируемых файлов (P1-09/P1-10, ТЗ-АРХ-4-АУДИТ §8 I2–I4). */
const R5_DIRS = [
  { dir: "lib/mcp-hub/agent/core", hard: 700, warn: 550, density: true },
  { dir: "lib/mcp-hub/code-index", hard: 1060, warn: 700, density: false },
]
for (const { dir, hard, warn, density } of R5_DIRS) {
  if (!exists(dir)) continue
  for (const file of walk(path.join(root, dir))) {
    const r = rel(file)
    const lines = read(r).split("\n")
    if (!OWN_BUDGET.has(r)) {
      if (lines.length > hard) note("R5-line-limit", r, lines.length, `модуль ${lines.length} строк > ${hard} (бюджет §4.1 / ТЗ-АРХ-3 §3.2.3)`)
      else if (lines.length > warn) warnings.push(`[R5-line-limit] ${r}: ${lines.length} строк > ${warn} (предупреждение)`)
    }
    if (density) {
      const longLines = lines.filter(line => line.length > DENSITY_CHAR).length
      const pct = (longLines / Math.max(1, lines.length)) * 100
      if (pct > DENSITY_LIMIT_PCT) note("R5-line-limit", r, lines.length, `плотность: ${pct.toFixed(1)}% строк длиннее ${DENSITY_CHAR} символов > ${DENSITY_LIMIT_PCT}% (запрет искусственной укладки в одну строку)`)
    }
  }
}

/* --- R6: запрет селектора .lastIndexOf("user") (A-06) --------------------- */
for (const file of libFiles) {
  const r = rel(file)
  if (!r.startsWith("lib/mcp-hub/agent/")) continue
  read(r).split("\n").forEach((line, i) => {
    if (/\.lastIndexOf\(\s*(['"])user\1\s*\)/.test(line) && !isComment(line)) {
      note("R6-last-user-selector", r, i + 1, "селектор .lastIndexOf(\"user\") — только isRealStoredUserMessage/lastRealStoredUserIndex (core/transcript, A-06)")
    }
  })
}

/* --- R7: ЕДИНСТВЕННЫЙ observeCall(loopGuard) (ТЗ-АРХ-3 P0-2) -------------- */
{
  // loop-guard.ts — МОДУЛЬ-ОПРЕДЕЛЕНИЕ observeCall (+ compat-обёртки v1
  // observeError/observeSuccess): его вызовы — реализация, не точки учёта.
  const R7_DEFINITION_MODULE = "lib/mcp-hub/agent/loop-guard.ts"
  let executorCalls = 0
  for (const file of libFiles) {
    const r = rel(file)
    if (!r.startsWith("lib/mcp-hub/agent/")) continue
    if (r === R7_DEFINITION_MODULE) continue
    const isExecutor = r === "lib/mcp-hub/agent/core/tool-executor.ts"
    read(r).split("\n").forEach((line, i) => {
      if (isComment(line)) return
      const calls = (line.match(/\bobserveCall\s*\(/g) ?? []).length
      if (!calls) return
      if (isExecutor) executorCalls += calls
      else note("R7-single-loop-guard", r, i + 1, "observeCall( вне core/tool-executor.ts — единственная точка loopGuard (ТЗ-АРХ-3 P0-2)")
    })
  }
  if (executorCalls !== 1) note("R7-single-loop-guard", "lib/mcp-hub/agent/core/tool-executor.ts", 0, `внутри tool-executor.ts ровно 1 вызов observeCall( обязателен, найдено ${executorCalls}`)
}

/* --- R8: замороженный TurnConfig — 0 чтений настроек в ядре (ARCH5 §3.2.1) */
const R8_TARGETS = [
  "lib/mcp-hub/agent/core/turn-engine.ts",
  "lib/mcp-hub/agent/core/turn-init.ts",
  "lib/mcp-hub/agent/core/turn-completion.ts",
  "lib/mcp-hub/agent/core/turn-commit.ts",
  "lib/mcp-hub/agent/core/tool-executor.ts",
  "lib/mcp-hub/agent/core/tool-ingest.ts",
  "lib/mcp-hub/agent/core/goal-decision.ts",
  "lib/mcp-hub/agent/core/goal/machine.ts",
  "lib/mcp-hub/agent/core/goal/record.ts",
  "lib/mcp-hub/agent/core/goal/texts.ts",
  "lib/mcp-hub/agent/core/goal/predicates.ts",
  "lib/mcp-hub/agent/core/goal/derive.ts",
  "lib/mcp-hub/agent/core/goal/migrate.ts",
  "lib/mcp-hub/agent/core/continuation-scheduler.ts",
  "lib/mcp-hub/agent/core/step-kernel.ts",
  // Роль «subagent»: параметры заморожены при создании сессии (resolveSharedRuntime).
  "lib/mcp-hub/delegate/worker.ts",
  "lib/mcp-hub/agent/core/context-engine-worker.ts",
  "lib/mcp-hub/delegate/worker-tools.ts",
  "lib/mcp-hub/delegate/worker-report.ts",
]
for (const target of R8_TARGETS) {
  if (!exists(target)) continue
  read(target).split("\n").forEach((line, i) => {
    if (isComment(line)) return
    if (/\b(?:readSettings|experimentEnabled)\s*\(/.test(line)) {
      note("R8-no-scattered-config", target, i + 1, "readSettings(/experimentEnabled( в ядре хода — параметры приходят только через TurnConfig (ARCH5 §3.2.1)")
    }
  })
}

/* --- R9: единый рантайм — воркер работает на общем ядре (ARCH5 §3.3.2) --- */
const R9_WORKER = ["lib/mcp-hub/delegate/worker.ts", "lib/mcp-hub/agent/core/context-engine-worker.ts", "lib/mcp-hub/delegate/worker-tools.ts", "lib/mcp-hub/delegate/worker-report.ts"]
for (const target of R9_WORKER) {
  if (!exists(target)) continue
  read(target).split("\n").forEach((line, i) => {
    if (isComment(line)) return
    // Компакция — только через общий ContextEngine (runPhysicalStage / runProviderCompactionStage).
    if (/\b(?:compactPhysically|serverCompaction)\s*\(/.test(line)) note("R9-single-runtime", target, i + 1, "прямой compactPhysically(/serverCompaction( в воркере — только через общий ContextEngine (ARCH5 §3.3.2)")
    // Сетевые попытки — только через общий допуск (completeWithAdmission): прямой client.complete( запрещён.
    if (/\bclient\.complete\s*\(/.test(line)) note("R9-single-runtime", target, i + 1, "прямой client.complete( в воркере — только completeWithAdmission (PreparedRequest + UsageLedger, ARCH5 §3.3.2)")
  })
}
// Цикл итераций воркера — общий step-kernel (второго цикла нет).
if (exists("lib/mcp-hub/delegate/worker.ts") && !/\brunStepLoop\s*[<(]/.test(read("lib/mcp-hub/delegate/worker.ts"))) {
  note("R9-single-runtime", "lib/mcp-hub/delegate/worker.ts", 0, "воркер обязан исполнять итерации через общий runStepLoop (agent/core/step-kernel.ts)")
}
// ARCH7 7.3 (§2.4): контекст воркера — общий ContextEngine (профиль worker): пре-флайт и сжатие.
if (exists("lib/mcp-hub/delegate/worker.ts")) {
  const worker = read("lib/mcp-hub/delegate/worker.ts").split("\n").filter(line => !isComment(line)).join("\n")
  if (!/\bprepareWorkerContext\s*\(/.test(worker) || !/\bcompactWorkerContext\s*\(/.test(worker)) note("R9-single-runtime", "lib/mcp-hub/delegate/worker.ts", 0, "воркер обязан готовить контекст через ContextEngine: prepareWorkerContext( перед запросом и compactWorkerContext( для сжатия (core/context-engine-worker.ts, ARCH7 7.3)")
}
if (exists("lib/mcp-hub/agent/core/turn-engine.ts") && !/\brunStepLoop\s*[<(]/.test(read("lib/mcp-hub/agent/core/turn-engine.ts"))) {
  note("R9-single-runtime", "lib/mcp-hub/agent/core/turn-engine.ts", 0, "TurnStepEngine обязан исполнять итерации через общий runStepLoop")
}

/* --- R8+ / R16: единый источник настроек и режима (ARCH6 §4.5, §4.2) ----- */
{
  // Код без комментариев: блочные целиком, строчные — с первого «//» вне строк.
  const stripComments = text => text.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, " ")).split("\n").map(line => {
    let quotes = { "'": 0, '"': 0, "`": 0 }
    for (let i = 0; i < line.length - 1; i++) {
      const ch = line[i]
      if (ch in quotes && line[i - 1] !== "\\") quotes[ch]++
      if (ch === "/" && line[i + 1] === "/" && quotes["'"] % 2 === 0 && quotes['"'] % 2 === 0 && quotes["`"] % 2 === 0 && line[i - 1] !== ":") return line.slice(0, i)
    }
    return line
  })
  const SCOPE = libFiles.map(rel).filter(f => f.startsWith("lib/mcp-hub/agent/") || /^lib\/mcp-hub\/delegate\/worker[^/]*\.ts$/.test(f))
  const inPolicy = f => f.startsWith("lib/mcp-hub/agent/core/policy/")
  // R8+ (а): сырые читатели настроек — только снимок (и определение методик).
  const RAW_READER_ALLOWED = new Set(["lib/mcp-hub/agent/core/policy/settings-snapshot.ts", "lib/mcp-hub/agent/experiments.ts"])
  // R8+ (б): ядро хода и воркер не читают даже снимок — он приходит в TurnConfig.
  // Исключение — конструктор воркера (INIT роли subagent).
  const SNAPSHOT_READER_ALLOWED_IN_KERNEL = new Set(["lib/mcp-hub/delegate/worker.ts"])
  const isKernel = f => (f.startsWith("lib/mcp-hub/agent/core/") && !inPolicy(f)) || /^lib\/mcp-hub\/delegate\/worker[^/]*\.ts$/.test(f)
  // R16 (а, б): хранимые флаги режима — только политика, типы и слой хранения.
  const STORED_FLAGS_ALLOWED = new Set(["lib/mcp-hub/agent/types.ts", "lib/mcp-hub/agent/store.ts", "lib/mcp-hub/agent/core/chat-repository.ts"])
  for (const file of SCOPE) {
    const lines = stripComments(read(file))
    lines.forEach((line, i) => {
      if (!RAW_READER_ALLOWED.has(file) && /\b(?:readSettings|readConfig|experimentEnabled)\s*\(/.test(line)) {
        note("R8+-single-settings-reader", file, i + 1, "readSettings(/readConfig(/experimentEnabled( вне core/policy/settings-snapshot.ts — читайте снимок (ARCH6 §4.5)")
      }
      if (isKernel(file) && !SNAPSHOT_READER_ALLOWED_IN_KERNEL.has(file) && /\b(?:readSettingsSnapshot|readHubConfig|readHubConfigView|readUserSettings|readExperimentFlags|readTokenEconomyProfile|readRawTokenEconomy|readCodeIndexSettings|livePolicy|snapshotFromSettings)\s*\(/.test(line) && file !== "lib/mcp-hub/agent/core/turn-config.ts") {
        note("R8+-single-settings-reader", file, i + 1, "ядро хода/воркер читает настройки — значения приходят только через TurnConfig (policy/runtime)")
      }
      if (inPolicy(file)) return
      if (!STORED_FLAGS_ALLOWED.has(file)) {
        if (/\.(?:planMode|persistMode|tokenEconomy|livePersistMode)\b/.test(line)) note("R16-mode-in-policy", file, i + 1, "чтение хранимого флага режима — только modeOf()/политика (core/policy, ARCH6 §4.2)")
        if (/(?:^|[\s,{(])(?:planMode|persistMode|livePersistMode|tokenEconomy)\??\s*:(?!:)/.test(line) || /\b(?:const|let|var)\s+(?:planMode|persistMode|tokenEconomy)\b/.test(line)) {
          note("R16-mode-in-policy", file, i + 1, "параметр/поле с именем флага режима — передавайте поле политики (readOnly, planTurn, continueAcrossTurns, …)")
        }
      }
      // Литерал как значение режима: сравнение, тернарник, тип-объединение, аргумент (пути ФС — не режим).
      if (!/\bpath\.(?:join|resolve)\(/.test(line) && /(?:[!=]==\s*|\?\s*|:\s*|\|\s*|[(,]\s*)(['"`])(?:economy|quality)\1|(['"`])(?:economy|quality)\2\s*(?:[!=]==|\||[,)])/.test(line)) note("R16-mode-in-policy", file, i + 1, "литерал режима \"economy\"/\"quality\" вне core/policy — используйте поля ContextSpec / THRESHOLD_CURVES")
      if (/\.(?:context|completion|access)\s*[!=]==?\s*['"`]/.test(line)) note("R16-mode-in-policy", file, i + 1, "сравнение оси режима вне core/policy — используйте поля политики")
    })
  }
}

/* --- R13: структурные пины (бывшие source-grep тесты, ARCH5 §4.1) -------- */
{
  const code = rel => read(rel).split("\n").filter(line => !isComment(line)).join("\n")
  for (const part of HUB_PARTS.filter(exists)) {
    // Запрет консоли адресован воркерам; внешние клиенты хаба им не связаны.
    if (/\bclassifyToolSafety\b/.test(code(part))) note("R13-structural-pins", part, 0, "хаб не фильтрует инструменты политикой безопасности (запрет консоли — только для воркеров)")
  }
  // Д66: isError-ответы инструментов журналируются с разбором причины —
  // ARCH7 7.2: в стадии post конвейера (pipeline/stages/post-execute.ts).
  {
    const post = exists("lib/mcp-hub/pipeline/stages/post-execute.ts") ? code("lib/mcp-hub/pipeline/stages/post-execute.ts") : ""
    const helpers = exists("lib/mcp-hub/pipeline/result-text.ts") ? code("lib/mcp-hub/pipeline/result-text.ts") : ""
    const cmp = /\.isError\s*===\s*(true|false)/.exec(helpers)
    if (!cmp || cmp[1] !== "true" || !/isErrorResult\(/.test(post) || !/explainKnownCause\(\s*text\s*\)/.test(post)) note("R13-structural-pins", "lib/mcp-hub/pipeline/stages/post-execute.ts", 0, "журнал отказов инструментов: стадия post должна разбирать isError (isErrorResult → `.isError === true`) с explainKnownCause(text) (Д66)")
  }
  if (exists("lib/mcp-hub/delegate/worker.ts") && !/\bfilterWriteToolsForWorker\s*\(/.test(code("lib/mcp-hub/delegate/worker.ts"))) {
    note("R13-structural-pins", "lib/mcp-hub/delegate/worker.ts", 0, "воркер обязан применять политику записи через filterWriteToolsForWorker (ДЕ26)")
  }
  if (exists("components/server-card.tsx")) {
    const card = code("components/server-card.tsx")
    if (/server\.lastError\s*&&\s*server\.status\s*!==\s*["']degraded["']/.test(card) || !card.includes("server.lastError")) {
      note("R13-structural-pins", "components/server-card.tsx", 0, "причина отказа (lastError) должна показываться и при status=degraded (Д65)")
    }
  }
}

/* --- R14: тестовые сессии — только через харнесс (ARCH5 §4.3) ----------- */
if (exists("tests")) {
  const testFiles = walk(path.join(root, "tests")).filter(f => /\.(?:test\.)?m?ts$/.test(f))
  for (const file of testFiles) {
    const rel = path.relative(root, file).split(path.sep).join("/")
    if (rel.startsWith("tests/helpers/")) continue
    fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (isComment(line)) return
      // Прямой конструктор без trackSessionService — утечка таймеров/воркеров.
      if (/new\s+AgentSessionService\s*\(/.test(line) && !/trackSessionService\s*\(/.test(line)) {
        note("R14-test-harness", rel, i + 1, "new AgentSessionService( в тесте — используйте createTestSessionService (tests/helpers/session-harness) или trackSessionService")
      }
    })
  }
}

/* --- R12 (часть 1): удалённые фасады не возвращаются (ARCH5 §3.4 п.5) ----- */
for (const removed of ["lib/mcp-hub/agent/core/goal-evidence.ts", "lib/mcp-hub/agent/token-economy-existing.ts", "lib/mcp-hub/agent/core/continuation-fsm.ts",
  // ARCH6 §3: два автомата цели и ручная синхронизация полей заменены core/goal/**.
  "lib/mcp-hub/agent/core/persist-fsm.ts", "lib/mcp-hub/agent/core/goal-lifecycle-fsm.ts", "lib/mcp-hub/agent/core/goal-state.ts", "lib/mcp-hub/agent/core/completion-policy.ts"]) {
  if (exists(removed)) note("R12-no-legacy-in-core", removed, 0, "удалённый модуль восстановлен — используйте core/goal/** (machine / record / texts / predicates) или context-archive")
}

/* ARCH7 7.3 (§2.4): лестница К1–К5 воркера заменена профилем worker ContextEngine. */
for (const removed of ["lib/mcp-hub/delegate/context-manager.ts", "lib/mcp-hub/delegate/worker-context.ts", "lib/mcp-hub/delegate/archive-retention.ts"]) {
  if (exists(removed)) note("R12-no-legacy-in-core", removed, 0, "удалённая лестница контекста воркера восстановлена — сжатие воркера только через ContextEngine (core/context-engine-worker.ts, профиль CONTEXT_TABLE.worker)")
}

/* --- R16b-goal-ssot: состояние цели — одна запись chat.goal (ARCH6 §3.1) ---- */
{
  const files = [...libFiles, ...appFiles, ...walk(path.join(root, "components"))].map(rel)
    .filter(f => f.startsWith("lib/mcp-hub/agent/") || f.startsWith("app/api/agent/") || f.startsWith("components/agent/") || /^lib\/mcp-hub\/delegate\/worker[^/]*\.ts$/.test(f))
  // Легаси-поля цели (≤ v41) читает только миграция на границе хранения.
  const CHATLIKE = "(?:chat|meta|stored|current|before|after|fresh|draft|target|live|liveChat|pendingChat|initial|getChat\\([^)]*\\)[!?]?)"
  const LEGACY = new RegExp(`\\b${CHATLIKE}\\??\\.(?:persistSatisfied|persistKicks|persistUserResolution|lastCommittedClaim|goalDecision|continuation)\\b`)
  // Запись цели — только машина цели, репозиторий (части владения) и миграция.
  const WRITERS = new Set(["lib/mcp-hub/agent/core/chat-repository.ts", "lib/mcp-hub/agent/chat-storage.ts", "lib/mcp-hub/agent/chat-pages.ts"])
  for (const file of files) {
    const inGoal = file.startsWith("lib/mcp-hub/agent/core/goal/")
    read(file).split("\n").forEach((line, i) => {
      if (isComment(line)) return
      if (!inGoal && LEGACY.test(line)) note("R16b-goal-ssot", file, i + 1, "легаси-поле цели (≤ v41) — читайте запись chat.goal через core/goal (derive/record)")
      if (!inGoal && !WRITERS.has(file) && new RegExp(`\\b${CHATLIKE}\\??\\.goal\\s*=(?!=)|\\.goal\\.phase\\b[^=]*=(?!=)|\\bphase\\.(?:status|kicks|reason|nextAt)\\s*=(?!=)`).test(line)) note("R16b-goal-ssot", file, i + 1, "прямая запись состояния цели — только переходом машины цели (updateGoal / reduceGoal)")
    })
  }
}

const { default: ts } = await import('typescript')
for (const file of libFiles) {
  const r = rel(file)
  const inCore = r.startsWith('lib/mcp-hub/agent/core/')
  if (!inCore && r !== 'lib/mcp-hub/agent/session.ts') continue
  const source = ts.createSourceFile(file, read(r), ts.ScriptTarget.Latest, true)
  const rangeGuard = /\/core\/tool-(guards|executor|ingest)\.ts$/.test(r)
  const fields = new Set(['start_line', 'startLine', 'end_line', 'endLine'])
  function visit(node) {
    const flag = (rule, message) => note(rule, r, source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, message)
    if (!r.endsWith('/core/transcript.ts') && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isElementAccessExpression(node.left)) {
      const target = node.left.expression
      if ((ts.isIdentifier(target) && target.text === 'messages') || (ts.isPropertyAccessExpression(target) && target.name.text === 'messages')) flag('R10-transcript-ssot', 'замена сообщения только через TurnTranscript')
    }
    const access = ts.isPropertyAccessExpression(node) ? node.name : ts.isElementAccessExpression(node) ? node.argumentExpression : ts.isBindingElement(node) ? node.propertyName ?? node.name : undefined
    if (rangeGuard && access && (ts.isIdentifier(access) || ts.isStringLiteral(access)) && fields.has(access.text)) flag('R11-single-range-parser', 'используйте readRangeInfo / normalizeReadRange')
    if (inCore && ts.isStringLiteral(node) && /(?:^|\/)token-economy-existing(?:\.[cm]?[jt]s)?$/.test(node.text)) {
      const parent = node.parent
      if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isExternalModuleReference(parent) || (ts.isCallExpression(parent) && (parent.expression.kind === ts.SyntaxKind.ImportKeyword || parent.expression.getText(source) === 'require'))) flag('R12-no-legacy-in-core', 'ядро не должно зависеть от legacy-мигратора')
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

/* --- R15: исходники воркера индекса = замыкание импортов worker-entry ---- */
{
  const dir = "lib/mcp-hub/code-index"
  if (exists(`${dir}/worker-host.ts`) && exists(`${dir}/worker-entry.ts`)) {
    const hostText = read(`${dir}/worker-host.ts`)
    const block = /WORKER_SOURCES\s*=\s*\[([\s\S]*?)\]/.exec(hostText)
    const listed = new Set(block ? [...block[1].matchAll(/["']([\w.-]+\.ts)["']/g)].map(m => m[1]) : [])
    const closure = new Set()
    const stack = ["worker-entry.ts"]
    while (stack.length) {
      const name = stack.pop()
      if (closure.has(name)) continue
      closure.add(name)
      const source = ts.createSourceFile(name, read(`${dir}/${name}`), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
      const visit = node => {
        let spec = null, typeOnly = false
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          spec = node.moduleSpecifier.text
          if (ts.isImportDeclaration(node)) {
            const clause = node.importClause
            typeOnly = !!clause && (clause.isTypeOnly || (!clause.name && !!clause.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(e => e.isTypeOnly)))
          } else typeOnly = node.isTypeOnly
        } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) spec = node.arguments[0].text
        if (spec && spec.startsWith("./") && !typeOnly) {
          const target = spec.slice(2).replace(/\.(?:js|ts)$/, "") + ".ts"
          if (exists(`${dir}/${target}`)) stack.push(target)
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    if (!block) note("R15-worker-sources", `${dir}/worker-host.ts`, 0, "не найден массив WORKER_SOURCES")
    for (const name of closure) if (!listed.has(name)) note("R15-worker-sources", `${dir}/worker-host.ts`, 0, `воркер импортирует ${name}, но его нет в WORKER_SOURCES — «Cannot find module» в worker_threads`)
    for (const name of listed) if (!closure.has(name)) note("R15-worker-sources", `${dir}/worker-host.ts`, 0, `${name} в WORKER_SOURCES не импортируется воркером (лишняя компиляция)`)
  }
}

/* --- R8+-hub-port: хаб читает настройки только через SettingsPort (ARCH7 §2.5, 7.0; 7.5 — все части хаба) */
for (const part of HUB_PARTS.filter(exists)) {
  read(part).split("\n").forEach((line, i) => {
    if (isComment(line)) return
    if (/(?<![\w.])(?:readSettings|readConfig|experimentEnabled|readHubConfig|readHubUserSettings|readHubConfigView|readUserSettings|readSettingsSnapshot)\s*\(/.test(line)) note("R8+-hub-port", part, i + 1, "прямое чтение настроек в хабе — только снимок порта core.settings() (lib/mcp-hub/settings-port.ts)")
  })
}

/* --- ARCH7: R8+ (в), R24–R27 ------------------------------------------- */
{
  const { checkArch7 } = await import("./guards/arch7.mjs")
  checkArch7({ root, ts, note, warn: message => warnings.push(message) })
}

for (const warning of warnings) console.warn("WARN:", warning)
if (violations.length) {
  console.error(`АРХИТЕКТУРНЫЕ ГАРДЫ: ${violations.length} нарушений`)
  for (const violation of violations) console.error("  " + violation)
  process.exit(1)
}

console.log("АРХИТЕКТУРНЫЕ ГАРДЫ: 0 нарушений" + (warnings.length ? `, ${warnings.length} предупреждений` : ""))
