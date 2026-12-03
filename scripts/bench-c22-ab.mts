/**
 * ТЗ-c22 §8.3.2 (Уровень 2): A/B-раннер экономии и качества (До vs После).
 *
 * Срезы:
 *   A (Baseline)        — механики E-01…E-06 ВЫКЛЮЧЕНЫ (MCP_HUB_EXPERIMENT без них);
 *   C (Full c22)        — все механики ВКЛЮЧЕНЫ;
 *   D (Абляция)         — leave-one-out по каждой механике (E-01…E-06).
 *
 * Режим: ТОЛЬКО offline — детерминированное проигрывание 12 задач 4 классов
 *   (К1 широкая разведка + багфикс, К2 итеративная доводка, К3 многоэтапная
 *   фича, К4 рефакторинг контракта) на реальных компонентах экономии
 *   (ingest-economy Delta-Read, Skeleton Guard, компакция B-01, Phase
 *   Checkpoint) — 0 запросов к LLM, воспроизводимо в CI.
 *
 * ТЗ-АРХ-4-АУДИТ (P0-05): прежний флаг `--live` НЕ делал прогон живым — он
 * менял только сообщение и метку JSON, а цикл всегда гонял runTask на
 * локальных заготовках; llmSteps инкрементировался без единого LLM-вызова,
 * а effectiveBillableInputTokens был суммой ОЦЕНОК. Флаг удалён; живой
 * стенд — отдельный явный раннер с реальным транспортом (см.
 * verify-scripts/context-live), без ключей он не запускается и никогда
 * не маркируется как offline-результат. Все числа этого скрипта —
 * оценки микробенча (estimated), не счёт провайдера.
 *
 * Артефакты: <reportDir>/bench-c22-ab-comparison.json и .md (сводная таблица
 * метрик §8.3.3 + вердикты KEEP/TUNE/DISABLE по абляции). ARCH5 §4.3: по
 * умолчанию reportDir = reports/local/ (вне release-files.json — прогон не
 * ломает SHA-256 архива); релизные reports/ перезаписываются ТОЛЬКО явным
 * флагом `--write-release-reports` (MCP_HUB_BENCH_WRITE_RELEASE=1).
 *
 * Запуск: pnpm bench:economy (node scripts/bench-economy.mjs → локально
 * закреплённый vitest; без npx и сетевой установки). `--live` → код 2 без
 * обращения к провайдеру.
 *
 * ТЗ V39-08: каждый срез исполняется в ИЗОЛИРОВАННОЙ конфигурации
 * (MCP_HUB_EXPERIMENT_EXCLUSIVE=1 — только флаги среза, без settings.json и
 * DEFAULT_EXPERIMENTS); манифест эффективных флагов сохраняется и сверяется
 * (неверный набор — ошибка среза); отрицательный контроль требует различия
 * A и C; механика, которую runTask не исполняет, получает `not_measured`, а
 * не DISABLE. Названия метрик различают ОЦЕНКУ размера результатов и
 * стабильность сериализованного префикса от оплаченного входа и cache hit.
 */
import fs from "node:fs"
import path from "node:path"
import { mkdtempSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { ingestToolResult } from "../lib/mcp-hub/agent/core/tool-result-ingestor"
import { compactPhysically } from "../lib/mcp-hub/agent/physical-compaction"
import { buildStateCard, applyPhaseCheckpoint, shouldPhaseCheckpoint } from "../lib/mcp-hub/agent/phase-checkpoint"
import { codeIndexFor, closeCodeIndexes } from "../lib/mcp-hub/code-index/service"
import { estimateTextTokens } from "../lib/mcp-hub/agent/token-estimate"
// ARCH7 7.5 (R33): настройки и методики — только через единственный читатель (settings-snapshot.ts).
import { readExperiment, readHubUserSettings } from "../lib/mcp-hub/agent/core/policy/settings-snapshot"
import { ToolCatalog, BUILTIN_TOOL_SERVERS } from "../lib/mcp-hub/agent/core/tool-catalog"
import { largeFileSkeletonGuard, extractSkeletonReadTargets } from "../lib/mcp-hub/agent/core/tool-guards"
import { readFilesRegistry } from "../lib/mcp-hub/agent/core/context-helpers"
import { currentContextState, appendEphemeralState } from "../lib/mcp-hub/agent/context-state"
import { prepareIterationContext } from "../lib/mcp-hub/agent/core/context-engine"
import { TurnTranscript } from "../lib/mcp-hub/agent/core/transcript"
import { TurnState } from "../lib/mcp-hub/agent/core/turn-state"
import { resolveTokenEconomy } from "../lib/mcp-hub/agent/token-economy-settings"
import { createProject, createChat } from "../lib/mcp-hub/agent/store"
import { refreshFileObservations } from "../lib/mcp-hub/agent/file-observations"
import { TASK_TOOL_DEFS } from "../lib/mcp-hub/agent/session-utils"
import { NOTES_TOOL_DEFS } from "../lib/mcp-hub/agent/notes"
import { ASK_USER_TOOL } from "../lib/mcp-hub/agent/session-utils"
import { CONTEXT_RECALL_TOOL } from "../lib/mcp-hub/agent/context-recall"
import { enabledExperiments } from "../lib/mcp-hub/agent/experiments"
import type { ChatMessage, ToolCall, ToolDef } from "../lib/mcp-hub/protocol"
import type { ToolCallRecord } from "../lib/mcp-hub/agent/types"
import type { CodeIndexSettings } from "../lib/mcp-hub/types"
import { mkParams, testChat, testLease, testToolGuardState, visibilityOf } from "../tests/helpers/builders"
import { runWorkerSlice } from "./bench-worker-slice.mts"
import { buildCoreSchemaSnapshot } from "./core-schema-snapshot"
import { CORE_PROMPT_BUDGET_TOKENS } from "../lib/mcp-hub/defaults/core-tools"
import { fileURLToPath, pathToFileURL } from "node:url"

type Slice = "A" | "C" | `D-${string}`
/** ARCH7 7.1: code-bundle и post-patch-status удалены; ast-skeleton слит в единый провайдер скелета (работает всегда при индексе). */
const ECONOMY_MECHANISMS = ["explore-scout", "delta-read", "phase-checkpoint"] as const
/** ТЗ V39-08: механики, которые runTask реально исполняет. Остальные
 *  (explore-scout) микробенч НЕ измеряет —
 *  их вердикт `not_measured`, а не DISABLE. */
const MEASURED_MECHANISMS: ReadonlySet<string> = new Set(["delta-read", "phase-checkpoint"])
/** ARCH7 7.6: механизмы ядра, включённые по умолчанию (ARCH7_76_DEFAULT_ON), — в базе всех срезов: срез C отражает умолчания 7.6. */
const BASE_FLAGS = ["bash-filter", "loop-guard", "lazy-tools", "agent-compact-tools", "mask-batches", "lazy-threshold", "patch-syntax-check", "ttl-continuation"] as const

/** Классы задач §8.3.2: 12 задач, по 3 на класс. */
const TASKS: Array<{ id: string; klass: "K1" | "K2" | "K3" | "K4"; title: string }> = [
  { id: "k1-1", klass: "K1", title: "Найти источник бага авторизации среди 12 файлов и исправить" },
  { id: "k1-2", klass: "K1", title: "Обзор незнакомого модуля отчётов + точечный багфикс" },
  { id: "k1-3", klass: "K1", title: "Разведка CSS-каскада кнопки оплаты + правка селектора" },
  { id: "k2-1", klass: "K2", title: "Итеративная доводка валидатора (5 циклов правка→тест)" },
  { id: "k2-2", klass: "K2", title: "Доводка парсера конфигов в файле 900+ строк" },
  { id: "k2-3", klass: "K2", title: "Полировка API-хендлера с прогонами тестов" },
  { id: "k3-1", klass: "K3", title: "Фича из 3 подзадач: модель → API → UI" },
  { id: "k3-2", klass: "K3", title: "Многоэтапный рефакторинг хранилища с компакциями" },
  { id: "k3-3", klass: "K3", title: "Миграция настроек: 3 фазы по 12+ итераций" },
  { id: "k4-1", klass: "K4", title: "Смена контракта функции с 6 вызывающими файлами" },
  { id: "k4-2", klass: "K4", title: "Рефакторинг модуля ротации со строгими тестами" },
  { id: "k4-3", klass: "K4", title: "Реструктуризация DI-связей + persistMode" },
]

interface TaskMetrics {
  taskId: string
  klass: string
  effectiveBillableInputTokens: number
  simulatedLlmSteps: number
  deltaReadHits: number
  skeletonGuardHits: number
  /** ТЗ V39-08: сколько файлов получили НАСТОЯЩИЙ AST-скелет из code-index при компакции. */
  astOutlines: number
  phaseCheckpoints: number
  cacheBreaksInPhase: number
}

function expectedFlags(slice: Slice): string[] {
  const enabled = slice === "C" || slice.startsWith("D-")
    ? [...ECONOMY_MECHANISMS.filter(m => slice !== `D-${m}`)]
    : [] // A: только базовые баг-фиксы (loop-guard и пр. не относятся к Этапу 6).
  return [...BASE_FLAGS, ...enabled]
}

/** ТЗ V39-08: изолированная конфигурация среза + проверка манифеста. */
function configureSlice(slice: Slice): string[] {
  process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE = "1"
  process.env.MCP_HUB_EXPERIMENT = expectedFlags(slice).join(",")
  const effective = [...enabledExperiments()].sort()
  const expected = [...expectedFlags(slice)].sort()
  if (JSON.stringify(effective) !== JSON.stringify(expected)) {
    throw new Error(`срез ${slice}: эффективные флаги ${effective.join(",")} ≠ ожидаемым ${expected.join(",")} — срез недостоверен`)
  }
  for (const m of ECONOMY_MECHANISMS) {
    if (readExperiment(m) !== expected.includes(m)) throw new Error(`срез ${slice}: readExperiment("${m}") не совпадает с манифестом`)
  }
  return effective
}

/** Детерминированное проигрывание класса задачи на компонентах экономии. */
async function runTask(task: (typeof TASKS)[number], root: string): Promise<TaskMetrics> {
  const metrics: TaskMetrics = { taskId: task.id, klass: task.klass, effectiveBillableInputTokens: 0, simulatedLlmSteps: 0, deltaReadHits: 0, skeletonGuardHits: 0, astOutlines: 0, phaseCheckpoints: 0, cacheBreaksInPhase: 0 }
  const file = path.join(root, `${task.id}.ts`)
  const lines = [
    ...Array.from({ length: 10 }, (_, i) => `export const api${i} = makeApi(${i});`),
    ...Array.from({ length: task.klass === "K2" ? 900 : 500 }, (_, i) => `  doWork(computeValue(${i}), "${"d".repeat(40)}"); // шаг ${i}`),
  ]
  fs.writeFileSync(file, lines.join("\n"))
  const rel = `${task.id}.ts`
  const history: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: task.title },
  ]
  const readTool = (id: string): ToolCall => ({ id, name: "fs__read_file", arguments: { path: rel } })
  const pushRead = (id: string, content: string) => {
    history.push({ role: "assistant", content: "", toolCalls: [readTool(id)] })
    history.push({ role: "tool", content, toolCallId: id, toolName: "fs__read_file" })
  }

  // Шаги задачи по классу: разведка (чтения) → правки → повторные чтения.
  const reads = task.klass === "K1" ? 3 : task.klass === "K2" ? 5 : 4
  for (let i = 0; i < reads; i++) {
    const call = readTool(`r${i}`)
    const edited = i === 0 ? lines.join("\n") : [...lines.slice(0, 300 + i), `  doWork(computeValue(${300 + i}), «правка v${i}»); // шаг ${300 + i}`, ...lines.slice(301 + i)].join("\n")
    // ARCH6: Delta-Read — явно из методики среза (ядро не читает эксперименты само).
    const outcome = ingestToolResult({ history, call, content: edited, isError: false, deltaRead: readExperiment("delta-read") })
    if (outcome.deltaRead) metrics.deltaReadHits++
    pushRead(`r${i}`, outcome.content)
    metrics.simulatedLlmSteps++
    metrics.effectiveBillableInputTokens += estimateTextTokens(outcome.content)
  }

  // Компакция (B-01 + E-05) на середине и Phase Checkpoint на границе.
  const rawOriginal: ChatMessage = { role: "tool", content: lines.join("\n"), toolCallId: "c1", toolName: "fs__read_file" }
  // ARCH5 §3.4 п.4 (V39-08): снимок файла на сообщении — physical-compaction
  // зовёт codeOutline ТОЛЬКО по economyFileSnapshots[0].path. Без снимка
  // AST-скелет не запрашивался вовсе и astOutlines всегда был 0.
  const stat = fs.statSync(file)
  const fileSnapshot = { path: file, mtime: stat.mtimeMs, size: stat.size, sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"), projectRoot: root }
  const midIngested: ChatMessage = { role: "tool", content: lines.join("\n").slice(0, 6000), toolCallId: "c1", toolName: "fs__read_file", economyIngested: true, economyOriginals: [rawOriginal], economyFileSnapshots: [fileSnapshot] }
  const midBatch: ChatMessage = { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "fs__read_file", arguments: { path: rel } }] }
  const service = codeIndexFor(root, () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 }))
  await service.reindexFilesNow([file])
  // ARCH5 (ревизия прогона): чтение со снимком файла стоит ПЕРЕД всеми полными
  // батчами чтений (reads ≥ 3). protectedContext защищает последние 3 батча
  // вместе с результатами — прежняя раскладка [r0, mid, r_{N-1}] держала mid
  // среди них, и codeOutline не вызывался ни разу (astOutlines = 0). Хвост
  // history.slice(-3) к тому же начинался с осиротевшего tool-сообщения.
  const compactionInput = [...history.slice(0, 2), midBatch, midIngested, ...history.slice(2)]
  // ARCH7 7.1: скелет компакции — единый провайдер (кодовый индекс), без методики.
  const compacted = compactPhysically(compactionInput, { replaceStale: true, limit: 10, target: 10, codeOutline: f => { try { const outline = service.getOutlineSync(f); if (outline) metrics.astOutlines++; return outline } catch { return null } } })
  if (compacted.stages.includes("skeletons")) metrics.skeletonGuardHits++
  // Сжатая история уходит префиксом следующего шага — её размер входит в оценку
  // (иначе вклад ast-skeleton в токенах был бы +0% при любом astOutlines).
  metrics.effectiveBillableInputTokens += compacted.after

  // Phase Checkpoint на границе (только К3 — многоэтапные).
  if (task.klass === "K3" && readExperiment("phase-checkpoint")) {
    const phaseTokens = history.reduce((sum, m) => sum + estimateTextTokens(m.content), 0) + 30_000 // разведка фазы
    if (shouldPhaseCheckpoint({ contextTokens: phaseTokens, windowTokens: 0, openTasks: 0, phaseComplete: true, newUserMessage: true }).apply) {
      const card = buildStateCard({ userGoal: task.title, constraints: [], edits: [{ path: rel }], verified: [], discarded: [], openTasks: [] })
      const { messages: kept } = applyPhaseCheckpoint([...history, { role: "assistant", content: "финал фазы" }], card)
      metrics.phaseCheckpoints++
      // Новая фаза начинается с лёгкого префикса.
      metrics.effectiveBillableInputTokens += kept.reduce((sum, m) => sum + estimateTextTokens(m.content), 0)
      metrics.cacheBreaksInPhase += 1 // осознанный сброс на границе фаз
    }
  }
  return metrics
}

/* ========================================================================= *
 * ТЗ-АРХ-3 (§3.2.5): 5 оффлайн-сценариев экономии + ворота DoD §3.3.5.
 * Артефакт: reports/bench-arch3-ab-comparison.md (НЕ входит в release-files).
 * ========================================================================= */

/* ARCH7 §5.2: стенды бенча — типизированные (tests/helpers/builders.ts), без приведений к never.
 * Аренда для реального TurnState — testLease() (клиент без LLM). */

function sharedPrefixBytes(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a[i] === b[i]) i++
  return i
}

/** Длинное «реалистичное» описание инструмента (как у MCP-серверов). */
const verboseDescription = (name: string) =>
  `Инструмент ${name}. Используй его, когда нужно выполнить операцию над файловой системой проекта: ` +
  "проверь путь относительно корня проекта, убедись, что файл существует, и только потом вызывай. " +
  "Результат возвращается в виде текста; для больших файлов используй диапазонное чтение. " +
  "Ошибки доступа возвращаются с isError=true и не требуют повтора с теми же аргументами. " +
  "Поддерживает относительные и абсолютные пути, разворачивает ~ и переменные окружения."

function mkHubTools(count: number): ToolDef[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `fs__tool_${i}`,
    description: verboseDescription(`tool_${i}`),
    inputSchema: {
      type: "object" as const,
      properties: {
        path: { type: "string", description: "Путь к файлу относительно корня проекта." },
        offset: { type: "number", description: "1-based начальная строка." },
        limit: { type: "number", description: "Сколько строк прочитать (по умолчанию 2000)." },
      },
      required: ["path"],
    },
  }))
}

async function arch3Scenarios(): Promise<Record<string, { value: number; target: string; passed: boolean; detail: string }>> {
  const gates: Record<string, { value: number; target: string; passed: boolean; detail: string }> = {}
  const root = mkdtempSync(path.join(tmpdir(), "arch3-bench-"))
  try {
    /* --- 1. schema-compaction: сырые vs compactToolDef, ≥25% ------------- */
    {
      configureSlice("C")
      const catalog = new ToolCatalog()
      const sessionTools: ToolDef[] = [...TASK_TOOL_DEFS, ...NOTES_TOOL_DEFS, ASK_USER_TOOL, CONTEXT_RECALL_TOOL, ...mkHubTools(12)]
      // ARCH7 §5.2: контекст видимости — через стенд с осью access (прежний литерал
      // {planMode, tokenEconomy} под приведением к never не имел обязательного поля access).
      const compacted = catalog.buildSchemasForTurn(sessionTools, visibilityOf({
        poolMode: "worker" as const, planMode: false, tokenEconomy: true, hasUnresolvedRecovery: false,
        workerScoutAvailable: false, allowedServers: [...BUILTIN_TOOL_SERVERS], codeIndexEnabled: true, requestExclusions: new Set<string>(),
      }))
      const raw = sessionTools.map(t => JSON.stringify(t)).join("\n")
      const packed = compacted.map(t => JSON.stringify(t)).join("\n")
      const rawTokens = estimateTextTokens(raw)
      const packedTokens = estimateTextTokens(packed)
      const names = compacted.map(t => t.name)
      const dupes = names.length - new Set(names).size
      const savingPct = rawTokens > 0 ? (1 - packedTokens / rawTokens) * 100 : 0
      gates["schema-compaction"] = { value: Number(savingPct.toFixed(1)), target: "≥ 25%", passed: savingPct >= 25 && dupes === 0, detail: `сырые ${rawTokens} → сжатые ${packedTokens} токенов; дублей имён: ${dupes}` }
    }

    /* --- 2. openai-state-cache: РЕАЛЬНЫЕ тела Responses API ---------------- *
     * ТЗ-АРХ-4 §6.3: тела собираются настоящим appendEphemeralState() из
     * context-state.ts (trailing developer-элемент), <state> — настоящим
     * currentContextState() с реестром readFilesRegistry по накапливаемым
     * записям хода; items — в формате Responses API (function_call /
     * function_call_output / input_text), как в llm-client. Измеряется
     * байт-в-байт совпадение JSON.stringify(body.input) между шагами 2..10. */
    {
      const dir = path.join(root, "state-cache")
      fs.mkdirSync(dir, { recursive: true })
      const readFiles = ["a.ts", "b.ts", "c.ts"]
      for (const name of readFiles) fs.writeFileSync(path.join(dir, name), `export const ${name.split(".")[0]} = 1\n`)
      const chat = testChat({ id: "ac_bench_state", messages: [] })
      const history: ChatMessage[] = [
        { role: "system", content: "Ты — агент хаба. " + "Правила работы с инструментами и проектом. ".repeat(60) },
        { role: "user", content: "Задание: реализовать фичу X по ТЗ. " + "Детали требования. ".repeat(80) },
      ]
      const records: ToolCallRecord[] = []
      const toResponsesInput = (messages: ChatMessage[]): Array<Record<string, unknown>> => messages.flatMap((m): Array<Record<string, unknown>> => {
        if (m.role === "system") return [] // инструкции едут в body.instructions (как в llm-client)
        if (m.role === "tool") return [{ type: "function_call_output", call_id: m.toolCallId ?? "call", output: m.content }]
        if (m.role === "assistant") return [
          ...(m.content ? [{ role: "assistant", content: [{ type: "output_text", text: m.content }] }] : []),
          ...(m.toolCalls ?? []).map(call => ({ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments ?? {}) })),
        ]
        return [{ role: "user", content: [{ type: "input_text", text: m.content }] }]
      })
      const bodies: string[] = []
      for (let step = 1; step <= 10; step++) {
        if (step > 1) {
          const read = readFiles[(step - 2) % readFiles.length]!
          records.push({ callId: `c${step}`, name: "fs__read_text_file", args: JSON.stringify({ path: read }), result: "ok", isError: false, durationMs: 1, at: step })
          history.push({ role: "assistant", content: `Шаг ${step - 1}: читаю файлы и правлю код. ` + "рассуждение ".repeat(30), toolCalls: [{ id: `c${step}`, name: "fs__read_text_file", arguments: { path: read } }] })
          history.push({ role: "tool", content: `содержимое файла ${read}: ` + "export const value = 42; ".repeat(120), toolCallId: `c${step}`, toolName: "fs__read_text_file" })
        }
        // Настоящий <state> с реестром прочитанных файлов шага.
        const state = currentContextState(chat, records, dir, undefined, { readFilesAfterCompaction: readFilesRegistry(records, new Set<string>(), dir) })
        // Настоящее тело Responses API + настоящая доставка эфемерного state.
        const body: Record<string, unknown> = {
          model: "bench-model",
          instructions: history[0]!.content,
          input: toResponsesInput(history.slice(1)),
          store: false, stream: true,
        }
        appendEphemeralState(body, state, "responses")
        bodies.push(JSON.stringify(body.input))
      }
      let ratioSum = 0
      let measured = 0
      for (let step = 1; step < bodies.length; step++) {
        const prev = bodies[step - 1]!
        const curr = bodies[step]!
        ratioSum += sharedPrefixBytes(prev, curr) / Math.max(1, prev.length)
        measured++
      }
      const avgPct = (ratioSum / Math.max(1, measured)) * 100
      // ТЗ V39-08: это стабильность СЕРИАЛИЗОВАННОГО префикса, а не измеренный cache hit провайдера.
      gates["serialized-prefix-stability"] = { value: Number(avgPct.toFixed(1)), target: "≥ 95%", passed: avgPct >= 95, detail: `среднее байт-в-байт совпадение JSON.stringify(body.input) на шагах 2..10 (${measured} переходов; реальные appendEphemeralState + currentContextState)` }
    }

    /* --- 3. skeleton-guard-range: >0% экономии, 0 ложных перехватов ----- */
    {
      const dir = path.join(root, "skeleton")
      fs.mkdirSync(dir, { recursive: true })
      const files = ["one.ts", "two.ts", "three.ts"].map(name => {
        const file = path.join(dir, name)
        fs.writeFileSync(file, Array.from({ length: 800 }, (_, i) => `export function fn${i}(a: number) { return a * ${i}; } // ${"p".repeat(30)}`).join("\n"))
        return { name, file }
      })
      const settings: CodeIndexSettings = { enabled: true, skeletonReadThresholdLines: 250, hybridLazyExternalMcp: true, maxFileBytes: 2 * 1024 * 1024 }
      const service = codeIndexFor(dir, () => settings)
      await service.reindexFilesNow(files.map(f => f.file))
      const state = testToolGuardState()
      // SkeletonGuardDeps читает только project.dir, state и порог скелета из codeIndexSettings.
      const deps = { project: { dir }, state, codeIndexSettings: settings, observeEconomyCounter: () => {} }
      let rawTokens = 0
      let guardTokens = 0
      let intercepted = 0
      for (const f of files) {
        const full: ToolCall = { id: `s-${f.name}`, name: "fs__read_file", arguments: { path: f.name } }
        const wide: ToolCall = { id: `w-${f.name}`, name: "fs__read_file_range", arguments: { path: f.name, offset: 1, limit: 600 } }
        rawTokens += estimateTextTokens(fs.readFileSync(f.file, "utf8"))
        for (const call of [full, wide]) {
          const outline = await largeFileSkeletonGuard(call, deps)
          if (outline !== null) { intercepted++; guardTokens += estimateTextTokens(outline) }
        }
      }
      // узкий диапазон (50 строк) НЕ перехватывается (NEW P0-4)
      const narrow: ToolCall = { id: "n1", name: "fs__read_file_range", arguments: { path: "one.ts", offset: 100, limit: 50 } }
      const narrowTargets = extractSkeletonReadTargets(narrow, 250)
      const narrowIntercepted = narrowTargets !== null
      const savingPct = rawTokens > 0 ? (1 - guardTokens / rawTokens) * 100 : 0
      gates["skeleton-guard-range"] = { value: Number(savingPct.toFixed(1)), target: "> 0% (и 0 ложных перехватов узкого чтения)", passed: savingPct > 0 && !narrowIntercepted && intercepted > 0, detail: `${intercepted} перехватов широких чтений; узкий limit=50 перехвачен: ${narrowIntercepted}` }
    }

    /* --- 4. ast-skeleton-compaction: AST-скелет SQLite, >0% vs raw ------- */
    {
      const dir = path.join(root, "ast")
      fs.mkdirSync(dir, { recursive: true })
      const files = Array.from({ length: 4 }, (_, f) => {
        const file = path.join(dir, `module${f}.ts`)
        fs.writeFileSync(file, Array.from({ length: 400 }, (_, i) => `export function handler${f}_${i}(req: Request) { return Response.json({ ok: true, i: ${i} }); } // ${"c".repeat(30)}`).join("\n"))
        return { rel: `module${f}.ts`, file, text: fs.readFileSync(file, "utf8") }
      })
      const settings: CodeIndexSettings = { enabled: true, skeletonReadThresholdLines: 250, hybridLazyExternalMcp: true, maxFileBytes: 2 * 1024 * 1024 }
      const service = codeIndexFor(dir, () => settings)
      await service.reindexFilesNow(files.map(f => f.file))
      // История > T: 4 РАЗНЫХ чтения (без дублей) с живыми снапшотами путей —
      // стадия skeletons берёт НАСТОЯЩИЙ AST-скелет из SQLite code-index.
      const history: ChatMessage[] = [
        { role: "system", content: "sys" },
        { role: "user", content: "отрефактори модули" },
        ...files.flatMap((f, i) => [
          { role: "assistant" as const, content: "", toolCalls: [{ id: `a${i}`, name: "fs__read_file", arguments: { path: f.rel } }] },
          { role: "tool" as const, content: f.text, toolCallId: `a${i}`, toolName: "fs__read_file", // Стадия skeletons читает только path снапшота; прочие поля — полные и нейтральные (прежде `hash` под приведением к never).
          economyFileSnapshots: [{ path: f.file, start: 0, end: 400, mtime: 0, size: 0, sha256: `h${i}` }] },
        ]),
      ]
      const count = (messages: ChatMessage[]) => messages.reduce((sum, m) => sum + estimateTextTokens(m.content), 0)
      const before = count(history)
      const withAst = compactPhysically([...history], { replaceStale: true, limit: 400, target: 300, codeOutline: f => { try { return service.getOutlineSync(f) } catch { return null } } })
      const after = count(withAst.messages)
      const usedSkeletons = withAst.stages.includes("skeletons")
      const savingPct = before > 0 ? (1 - after / before) * 100 : 0
      gates["ast-skeleton-compaction"] = { value: Number(savingPct.toFixed(1)), target: "> 0% (стадия skeletons из SQLite)", passed: savingPct > 0 && usedSkeletons, detail: `история ${before} → ${after} токенов; стадии: ${withAst.stages.join(",") || "нет"}; AST-скелет применён: ${usedSkeletons}` }
    }

    /* --- 5. post-compaction-state-registry: РЕАЛЬНЫЙ prepareIterationContext *
     * ТЗ-АРХ-4 §6.3: итерация N — реальная компакция (маскирование stale),
     * итерация N+1 — NOOP с ТЕМ ЖЕ TurnState: строка «Уже изучены в этом
     * ходе» обязана присутствовать в result.stateContent на ОБОИХ шагах и
     * весить ≤ 40 токенов (липкий readFilesAfterCompaction, P1-1). */
    {
      const dir = path.join(root, "registry")
      fs.mkdirSync(dir, { recursive: true })
      for (const name of ["a.ts", "b.ts", "c.ts"]) fs.writeFileSync(path.join(dir, name), `export const ${name.split(".")[0]} = 1\n`)
      const staleFile = path.join(dir, "a.ts")
      const staleText = "данные устаревшего чтения\n".repeat(2400)
      fs.writeFileSync(staleFile, staleText)
      const staleStat = fs.statSync(staleFile)
      const staleMessage: ChatMessage = { role: "tool", content: staleText, toolCallId: "t1", toolName: "fs__read_text_file", economyFileSnapshots: [{ path: staleFile, mtime: staleStat.mtimeMs, size: staleStat.size, sha256: "0".repeat(64) }] }
      fs.writeFileSync(staleFile, "export const a = 2\n")
      const batch = (n: number): ChatMessage[] => [
        { role: "assistant", content: "", toolCalls: [{ id: `t${n}`, name: "fs__read_text_file", arguments: { path: `f${n}.ts` } }] },
        { role: "tool", content: `ok ${n}`, toolCallId: `t${n}`, toolName: "fs__read_text_file" },
      ]
      const messages: ChatMessage[] = [
        { role: "system", content: "sys" },
        { role: "user", content: "задание" },
        { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "fs__read_text_file", arguments: { path: "a.ts" } }] },
        staleMessage,
        ...batch(2), ...batch(3), ...batch(4),
        { role: "assistant", content: "готово" },
      ]
      await refreshFileObservations([staleMessage])
      const records: ToolCallRecord[] = [
        { callId: "r1", name: "fs__read_text_file", args: JSON.stringify({ path: "a.ts" }), result: "ok", isError: false, durationMs: 1, at: 1 },
        { callId: "r2", name: "fs__read_file_range", args: JSON.stringify({ path: "b.ts", offset: 1, limit: 9 }), result: "ok", isError: false, durationMs: 1, at: 2 },
        { callId: "r3", name: "fs__read_text_file", args: JSON.stringify({ path: "c.ts" }), result: "ok", isError: false, durationMs: 1, at: 3 },
      ]
      const benchProject = createProject({ name: "Бенчмарк", dir, dirWasPreexisting: false })
      const benchChat = createChat(benchProject.id)
      const transcript = TurnTranscript.begin(messages, "bench-registry")
      const turn = new TurnState(testLease(), "worker")
      // ARCH7 §5.2: mkParams — стенд builders (клиент компакции без LLM).
      const iteration = () => mkParams({
        chatId: benchChat.id, turn, transcript, messages,
        settings: resolveTokenEconomy(readHubUserSettings().tokenEconomy),
        projectDir: dir,
        buildState: (occurred, view) => currentContextState(benchChat, records, dir, undefined, { ...(occurred ? { readFilesAfterCompaction: readFilesRegistry(records, new Set(view.stale.values()), dir) } : {}) }),
      }, { currentUserMessage: messages[1] })
      // Итерация N: НАТУРАЛЬНЫЙ stale-masking (staleTokens ≈ 18k > 12k при
      // estimate < T) → STALE_MASK_ONLY с реальным маскированием → компакция.
      const stepN = await prepareIterationContext(iteration())
      // Итерация N+1: политика естественная (история уже сжата) → NOOP.
      const stepN1 = await prepareIterationContext(iteration())
      const line = (state: string) => state.split("\n").find(l => l.includes("Уже изучены")) ?? ""
      const tokensN = estimateTextTokens(line(stepN?.stateContent ?? ""))
      const tokensN1 = estimateTextTokens(line(stepN1?.stateContent ?? ""))
      const compacted = (stepN?.stages.length ?? 0) > 0
      const noop = (stepN1?.stages.length ?? 0) === 0
      gates["post-compaction-state-registry"] = { value: Math.max(tokensN, tokensN1), target: "≤ 40 токенов на N (компакция) и N+1 (NOOP)", passed: tokensN > 0 && tokensN <= 40 && tokensN1 > 0 && tokensN1 <= 40 && compacted && noop, detail: `N: ${tokensN} ток. (${stepN?.stages.join(",") || "нет"}), N+1: ${tokensN1} ток. (NOOP: ${noop}); файлов в реестре: ${readFilesRegistry(records, new Set(), dir).length}` }
    }

    /* --- ворота DoD: delta-read ≥ 40% (А/С из основного прогона ниже) ---- */
    // вычисляется в основном прогоне (срезы A vs C) и дописывается отдельно.
    return gates
  } finally {
    // каталог чистится вызывающим (code-index закрывается в main)
  }
}

export const LIVE_REMOVED_MESSAGE = "ОШИБКА: флаг --live удалён (аудит ARCH4 P0-05): он менял только метку JSON, а прогон всегда шёл по локальным заготовкам без единого LLM-запроса. Живой стенд — отдельный явный раннер с реальным транспортом и ключами провайдера (verify-scripts/context-live); его результаты никогда не маркируются этим скриптом."

export interface EconomyBenchResult {
  passed: boolean
  failures: string[]
  manifest: Record<string, string[]>
  reportDir: string
}

/** ARCH5 §4.3: каталог отчётов по умолчанию — reports/local (не релизный);
 * релизный reports/ — только по явному флагу/переменной. */
export function defaultBenchReportDir(cwd = process.cwd()): string {
  const release = process.argv.includes("--write-release-reports") || process.env.MCP_HUB_BENCH_WRITE_RELEASE === "1"
  return release ? path.join(cwd, "reports") : path.join(cwd, "reports", "local")
}

/** ТЗ V39-08: прогон без process.exit — код выхода решает вызывающий по passed. */
export async function runEconomyBench(opts: { reportDir?: string } = {}): Promise<EconomyBenchResult> {
  const reportDir = opts.reportDir ?? defaultBenchReportDir()
  const failures: string[] = []
  const savedEnv = { exp: process.env.MCP_HUB_EXPERIMENT, exclusive: process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE }
  const root = mkdtempSync(path.join(tmpdir(), "c22-ab-"))
  try {
  const slices: Slice[] = ["A", "C", ...ECONOMY_MECHANISMS.map(m => `D-${m}` as Slice)]
  const results: Record<string, { slice: Slice; metrics: TaskMetrics[] }> = {}
  const manifest: Record<string, string[]> = {}
  for (const slice of slices) {
    try {
      manifest[slice] = configureSlice(slice)
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
      continue
    }
    const metrics: TaskMetrics[] = []
    for (const task of TASKS) metrics.push(await runTask(task, root))
    results[slice] = { slice, metrics }
  }
  // ARCH7 7.3: срез W — воркер (роль subagent) на общем движке контекста, флаги среза C.
  let worker: Awaited<ReturnType<typeof runWorkerSlice>> | null = null
  try {
    manifest.W = configureSlice("C")
    worker = await runWorkerSlice()
    if (worker.reports < worker.tasks.length) failures.push(`срез W: отчёт получен в ${worker.reports} задачах из ${worker.tasks.length}`)
  } catch (error) {
    failures.push(`срез W: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!results.A || !results.C) {
    fs.mkdirSync(reportDir, { recursive: true })
    fs.writeFileSync(path.join(reportDir, "bench-c22-ab-comparison.json"), JSON.stringify({ mode: "offline-deterministic", estimated: true, passed: false, failures, manifest }, null, 2))
    return { passed: false, failures, manifest, reportDir }
  }

  // Сводка §8.3.3.
  const total = (slice: Slice, key: keyof TaskMetrics) => (results[slice]?.metrics ?? []).reduce((sum, m) => sum + (m[key] as number), 0)
  // ТЗ V39-08: отрицательный контроль — срезы с РАЗНЫМИ флагами обязаны
  // давать разные наблюдения измеряемых механик; одинаковые A и C означают
  // неверную настройку сравнения, а не «нулевую экономию».
  const signature = (slice: Slice) => JSON.stringify(["effectiveBillableInputTokens", "deltaReadHits", "skeletonGuardHits", "astOutlines", "phaseCheckpoints"].map(k => total(slice, k as keyof TaskMetrics)))
  if (signature("A") === signature("C")) failures.push("отрицательный контроль: срезы A и C дали одинаковые наблюдения — сравнение настроено неверно")
  if (total("A", "deltaReadHits") > 0) failures.push(`срез A: ${total("A", "deltaReadHits")} срабатываний Delta-Read при выключенной механике`)
  // Флаг включён, а AST-скелет не получен ни разу (нет SQLite/индекса) —
  // это честное «не измерено», а не «без вклада»: отдельной причиной.
  if (total("C", "astOutlines") === 0) failures.push("срез C: провайдер скелета (code-index) не дал скелета ни для одного файла — стадия skeletons не измерена")
  for (const m of MEASURED_MECHANISMS) {
    if (results[`D-${m}` as Slice] && signature(`D-${m}` as Slice) === signature("C")) failures.push(`абляция D-${m} не отличается от C — механика не измерена`)
  }
  // ARCH7 7.6 (§8.3, «надбавка на шаг»): системный промпт + схемы ядра на 4 политиках (R29).
  const coreSnapshot = buildCoreSchemaSnapshot(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."))
  const coreOverhead = Object.fromEntries(Object.entries(coreSnapshot.policies).map(([key, row]) => [key, { visible: row.visible, schemaTokens: row.schemaTokens, promptTokens: row.promptTokens, total: row.total }]))
  for (const [key, row] of Object.entries(coreSnapshot.policies)) if (row.total > CORE_PROMPT_BUDGET_TOKENS) failures.push(`надбавка на шаг ${key}: ${row.total} > ${CORE_PROMPT_BUDGET_TOKENS} токенов (R29)`)
  const summary = {
    generatedAt: new Date().toISOString(),
    coreOverhead,
    mode: "offline-deterministic",
    estimated: true,
    metricsNote: "все числа — оценки микробенча на локальных компонентах экономии; 0 запросов к LLM, счётчика провайдера нет",
    tasks: TASKS.length,
    manifest,
    metricNames: {
      estimatedResultTokens: "оценка размера тел результатов/префикса (estimateTextTokens), НЕ оплаченный вход провайдера и НЕ cache hit",
    },
    slices: [...slices.map(slice => ({
      slice: slice as string,
      flags: manifest[slice] ?? null,
      estimatedResultTokens: total(slice, "effectiveBillableInputTokens"),
      simulatedLlmSteps: total(slice, "simulatedLlmSteps"),
      deltaReadHits: total(slice, "deltaReadHits"),
      skeletonGuardHits: total(slice, "skeletonGuardHits"),
      phaseCheckpoints: total(slice, "phaseCheckpoints"),
    })), ...(worker ? [{
      // Срез W: оценка входа всех запросов воркера (основные + служебная выжимка).
      slice: "W",
      flags: manifest.W ?? null,
      estimatedResultTokens: worker.estimatedInputTokens,
      simulatedLlmSteps: worker.requests,
      deltaReadHits: 0,
      skeletonGuardHits: 0,
      phaseCheckpoints: 0,
    }] : [])],
    worker,
  }
  const aTokens = total("A", "effectiveBillableInputTokens")
  const cTokens = total("C", "effectiveBillableInputTokens")
  const ablation = ECONOMY_MECHANISMS.map(mechanism => {
    const dTokens = total(`D-${mechanism}` as Slice, "effectiveBillableInputTokens")
    const contribution = cTokens > 0 ? ((dTokens - cTokens) / cTokens) * 100 : 0
    // ТЗ-АРХ-4-АУДИТ (P0-05/B1): три осмысленных вердикта из данных, включая
    // DISABLE (раньше тернарник без ветки DISABLE выдавал TUNE всегда).
    // Основа — offline-оценка вклада; финальное решение — за живым A/B.
    // ТЗ V39-08: неисполненная микробенчем механика — not_measured (её DISABLE не обоснован).
    const verdict = !MEASURED_MECHANISMS.has(mechanism) ? "not_measured" : contribution >= 3 ? "KEEP" : contribution >= 0.5 ? "TUNE" : "DISABLE"
    return { mechanism, tokensWithout: dTokens, contributionPct: Number(contribution.toFixed(1)), verdict, verdictBasis: MEASURED_MECHANISMS.has(mechanism) ? "offline-estimate" : "not-executed-by-microbench" }
  })
  const json = { ...summary, baselineVsFull: { aTokens, cTokens, savingPct: Number((aTokens > 0 ? (1 - cTokens / aTokens) * 100 : 0).toFixed(1)) }, ablation }

  fs.mkdirSync(reportDir, { recursive: true })
  fs.writeFileSync(path.join(reportDir, "bench-c22-ab-comparison.json"), JSON.stringify(json, null, 2))
  const md = [
    "# A/B-сравнение tz13-c22 (§8.3)",
    "",
    `Режим: ${json.mode}; задач: ${json.tasks}; срезы: A (Baseline, E-механики выключены), C (Full c22), D-<механика> (абляция), W (воркер на движке контекста, флаги C; ARCH7 7.3).`,
    "",
    "| Срез | Оценка токенов результатов (не оплаченный вход) | simulatedLlmSteps | delta-read | skeletons | phase-checkpoints |",
    "|---|---:|---:|---:|---:|---:|",
    ...summary.slices.map(s => `| ${s.slice} | ${s.estimatedResultTokens} | ${s.simulatedLlmSteps} | ${s.deltaReadHits} | ${s.skeletonGuardHits} | ${s.phaseCheckpoints} |`),
    "",
    `**Baseline → Full c22: −${json.baselineVsFull.savingPct}% оценки размера результатов (не счёт провайдера, не cache hit; релизное решение по E — только парный живой прогон B2–B4).**`,
    "",
    "| Механика | Токены без неё | Вклад | Вердикт |",
    "|---|---:|---:|---|",
    ...ablation.map(a => `| ${a.mechanism} | ${a.tokensWithout} | +${a.contributionPct}% | ${a.verdict} |`),
    "",
    "Все числа — оценки офлайн-микробенча (estimated): 0 запросов к LLM, счётчика провайдера нет.",
    "Ворота качества (Pass@1, точность патчей, галлюцинации) проверяются отдельным явным живым раннером",
    "с реальным транспортом и ключами (verify-scripts/context-live); результаты живого прогона",
    "никогда не маркируются этим скриптом как offline и наоборот (аудит ARCH4 P0-05).",
  ].join("\n")
  fs.writeFileSync(path.join(reportDir, "bench-c22-ab-comparison.md"), md)
  console.log(md)
  console.log(`\nАртефакты: ${path.relative(process.cwd(), reportDir) || "."}/bench-c22-ab-comparison.{json,md}`)

  // ТЗ-АРХ-3 (§3.2.5): 5 сценариев + ворота DoD §3.3.5 — отдельный отчёт.
  const arch3 = await arch3Scenarios()
  const deltaReadSavingPct = (() => {
    // Delta-Read: повторное чтение с 1-строчной правкой против полного текста.
    const file = Array.from({ length: 600 }, (_, i) => `export const v${i} = ${i};`).join("\n")
    const edited = file.replace("export const v300 = 300;", "export const v300 = 301;")
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "d1", name: "fs__read_file", arguments: { path: "x.ts" } }] },
      { role: "tool", content: file, toolCallId: "d1", toolName: "fs__read_file" },
    ]
    const outcome = ingestToolResult({ history, call: { id: "d2", name: "fs__read_file", arguments: { path: "x.ts" } }, content: edited, isError: false, deltaRead: readExperiment("delta-read") })
    const full = estimateTextTokens(edited)
    const delta = estimateTextTokens(outcome.content)
    return full > 0 ? (1 - delta / full) * 100 : 0
  })()
  arch3["delta-read"] = { value: Number(deltaReadSavingPct.toFixed(1)), target: "≥ 40%", passed: deltaReadSavingPct >= 40, detail: "повторное чтение с правкой 1 строки из 600" }
  const arch3Md = [
    "# ТЗ-АРХ-3 · Оффлайн A/B-бенчмарк экономии (§3.2.5 / DoD §3.3.5)",
    "",
    `Сгенерирован: ${new Date().toISOString()}; режим: offline-детерминированный (0 запросов к LLM).`,
    "",
    "| Сценарий | Значение | Ворота DoD | Статус | Детали |",
    "|---|---:|---|---|---|",
    ...Object.entries(arch3).map(([name, g]) => `| ${name} | ${g.value} | ${g.target} | ${g.passed ? "PASS" : "FAIL"} | ${g.detail} |`),
    "",
    `**Итог: ${Object.values(arch3).every(g => g.passed) ? "все ворота пройдены" : "есть непройденные ворота"} (DoD §3.3.5).**`,
    "",
    "Сценарии: schema-compaction (сжатие схем инструментов), openai-state-cache",
    "(байт-в-байт префикс с эфемерным <state>), skeleton-guard-range (перехват",
    "широких чтений без ложных срабатываний на узких), ast-skeleton-compaction",
    "(AST-скелеты компакции из code-index), post-compaction-state-registry",
    "(липкий реестр изученных файлов в <state> на итерациях N и N+1),",
    "delta-read (дельта-чтение изменённого файла).",
  ].join("\n")
  fs.writeFileSync(path.join(reportDir, "bench-arch3-ab-comparison.md"), arch3Md)
  console.log("\n" + arch3Md)
  console.log(`\nАртефакт ТЗ-АРХ-3: ${path.relative(process.cwd(), reportDir) || "."}/bench-arch3-ab-comparison.md`)
  for (const [name, g] of Object.entries(arch3)) if (!g.passed) failures.push(`ворота ${name}: ${g.value} (${g.target})`)
  // Отчёт сохраняется и при провале (выше), итог — в JSON.
  fs.writeFileSync(path.join(reportDir, "bench-c22-ab-gates.json"), JSON.stringify({ passed: failures.length === 0, failures, manifest }, null, 2))
  return { passed: failures.length === 0, failures, manifest, reportDir }
  } finally {
    // ТЗ V39-05: closeCodeIndexes дожидается фактического exit воркеров —
    // принудительный process.exit(0) для маскировки живых хэндлов не нужен.
    await closeCodeIndexes()
    fs.rmSync(root, { recursive: true, force: true })
    if (savedEnv.exp === undefined) delete process.env.MCP_HUB_EXPERIMENT; else process.env.MCP_HUB_EXPERIMENT = savedEnv.exp
    if (savedEnv.exclusive === undefined) delete process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE; else process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE = savedEnv.exclusive
  }
}

/** CLI (прямой запуск файла): --live → 2; провал ворот → 1; успех → 0. */
async function cli(): Promise<number> {
  if (process.argv.includes("--live")) {
    console.error(LIVE_REMOVED_MESSAGE)
    return 2
  }
  const result = await runEconomyBench()
  if (!result.passed) console.error(`\nОФЛАЙН-ВОРОТА НЕ ПРОЙДЕНЫ:\n- ${result.failures.join("\n- ")}`)
  return result.passed ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().then(code => { process.exitCode = code }, error => { console.error(error); process.exitCode = 1 })
}
