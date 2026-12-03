/**
 * ARCH7 7.3 (§2.4): ContextEngine, профиль `worker` (роль subagent).
 *
 * Бывшая лестница К1–К5 воркера (delegate/context-manager.ts +
 * delegate/worker-context.ts) — теперь часть общего движка контекста. Воркер
 * не держит собственной логики сжатия: перед каждым запросом он вызывает
 * prepareWorkerContext, при context-400 — compactWorkerContext. Числа роли —
 * строка CONTEXT_TABLE.worker (капы поступления, окно, заметка, выжимка);
 * кривая порогов — строка режима (quality/economy) политики роли.
 *
 * Те же ступени, что у сессии чата, через те же функции ядра:
 *   провайдерская компакция — runProviderCompactionStage (core/context-helpers);
 *   физическая (stale-masking / прунинг) — runPhysicalStage (core/context-helpers);
 *   выжимка середины той же моделью — generateCumulativeSummary (agent/manual-summary),
 *     с проверкой; при отказе — детерминированная structuralDigest;
 *   пре-флайт — до HTTP-запроса; не влезает после hardPasses проходов —
 *     ContextOverflowError (уходим в смену эндпоинта, не тратя запрос).
 * Политика — workerContextPolicy (единый канал R3, core/context-engine.ts).
 */
import type { ChatMessage, ToolDef, WorkerCompletion } from "../../protocol"
import type { CompleteOptions, WorkerLLMClient } from "../../delegate/llm-client"
import { ProviderError } from "../../delegate/llm-client"
import { resolvedPricing } from "../../delegate/pricing"
import { capabilityProfile } from "../../delegate/capabilities/profile"
import { RECALL_TOOL_NAME } from "../../delegate/worker-prompt"
import { summaryNote, summaryPromptTokens, markPreviousSummary, stripSummaryNote, PREVIOUS } from "../../history-summary"
import { generateCumulativeSummary } from "../manual-summary"
import { alignHistoryCut, completeHistoryRange } from "../../context-history"
import { DEFAULT_STALE_ECONOMICS, type ContextPolicyResult, type StaleEconomics } from "../context-policy"
import type { ContextBudget } from "../context-budget"
import type { resolveTokenEconomy } from "../token-economy-settings"
import { structuralDigest } from "../physical-compaction"
import { protectedContext } from "../protected-context"
import { refreshFileObservations } from "../file-observations"
import { estimateTextTokens } from "../token-estimate"
import { sourceId } from "../summary-selection"
import { browserPanelContext } from "../browser-panel-context"
import { workerContextPolicy } from "./context-engine"
import { runPhysicalStage, runProviderCompactionStage } from "./context-helpers"
import { skeletonProvider } from "./skeleton-provider"
import type { CodeIndexToolSettings } from "../../code-index/service"
import type { WorkerContextRow, ThresholdCurve } from "./policy/table"
import { mergeNoteFromLlm, renderNoteWithPaths, type TaskStateNote } from "./task-state-note"
import type { HistoryArchive } from "./history-archive"
import { runSessionStartCompactHooks } from "../../pipeline/hooks"

export type LadderTrigger = "preflight-soft" | "preflight-hard" | "context-400"

/**
 * Бросается пре-флайтом ДО HTTP-запроса, когда после сжатия история всё
 * равно не влезает: уходим прямо в пере-выбор эндпоинта, не тратя сетевой
 * раунд-трип и слот минутного лимита.
 */
export class ContextOverflowError extends Error {
  constructor(
    message: string,
    /** Сколько токенов реально требуется (для диагностики «требуется ~X»). */
    readonly neededTokens: number,
    /** Окно текущего эндпоинта. */
    readonly contextTokens: number,
  ) {
    super(message)
    this.name = "ContextOverflowError"
  }
}

/* ------------------------------------------------------------------------ *
 * Окно эндпоинта (бывшее К4)
 * ------------------------------------------------------------------------ */

/** Окно текущего эндпоинта роли worker (строка CONTEXT_TABLE.worker.window). */
export interface WorkerWindow {
  /** Эффективное окно: (окно − оверхед) ∩ остаток квоты, не ниже пола; 0 — окно неизвестно. */
  contextTokens: number
  /** safety × contextTokens — граница, которой выжимка середины меряет свой вход. */
  hardThreshold: number
  /** Бюджет заметки для проверки путей выжимки, токены. */
  noteBudgetTokens: number
  /** Д76: паспортное окно модели — до урезания по остатку квоты. */
  windowTokens: number
  /** Д76: окно урезано остатком квоты, а не моделью. */
  budgetLimited: boolean
  /**
   * Д76: остаток квоты меньше пола. Пороги посажены на пол, но влезет ли
   * запрос — уже не гарантируется: сигнал сменить модель или сообщить
   * заказчику, а не молча сжимать дальше.
   */
  budgetBelowFloor: boolean
}

/**
 * Окно от паспортного окна эндпоинта и (Д76) живого остатка токенового окна
 * квоты; `Infinity`/не задан — ограничений нет.
 */
export function workerWindow(contextTokens: number, row: WorkerContextRow, budgetTokens?: number): WorkerWindow {
  const { safety, systemOverhead, minEffective } = row.window
  const win = Number.isFinite(contextTokens) && contextTokens > 0 ? Math.floor(contextTokens) : 0
  const requestLimit = typeof budgetTokens === "number" && Number.isFinite(budgetTokens) ? Math.max(0, budgetTokens) : undefined
  const cap = win > 0
    ? requestLimit !== undefined ? Math.min(Math.max(0, win - systemOverhead), requestLimit) : Math.max(0, win - systemOverhead)
    : 0
  const ctx = win > 0 ? Math.max(minEffective, cap) : 0
  const { budgetShare, budgetMin, budgetMax } = row.note
  return {
    contextTokens: ctx,
    hardThreshold: Math.floor(safety * ctx),
    noteBudgetTokens: Math.min(budgetMax, Math.max(budgetMin, Math.floor(budgetShare * ctx))),
    windowTokens: win,
    budgetLimited: requestLimit !== undefined && ctx < win,
    budgetBelowFloor: requestLimit !== undefined && requestLimit < minEffective,
  }
}

/* ------------------------------------------------------------------------ *
 * Метрики деградации (per-session)
 * ------------------------------------------------------------------------ */

/** Без счётчиков тихая деградация качества после сжатия невидима. */
export interface ContextMetrics {
  /** Прогоны сжатия: токены до/после по ступеням (1 — физическая, 2 — выжимка, 3 — скриптовая выжимка). */
  compressionRuns: Array<{ stage: 1 | 2 | 3; tokensBefore: number; tokensAfter: number; ratio: number }>
  /** Агент повторил вызов инструмента с теми же аргументами, что уже был до сжатия. */
  repeatToolCallAfterCompact: number
  /** Попадания в жёсткую границу (при работающем мягком пороге должно быть ~0). */
  hardThresholdHits: number
  /** Отклонённые выжимки (рост = текущая модель плохо суммаризирует). */
  summaryValidationFailures: number
  /** Частые recall одного блока = сжатие слишком агрессивно. */
  recallCount: number
  /** Служебные вызовы движка (выжимка) — учитываются отдельно от основных. */
  internalCalls: number
  /** Сколько tool-результатов усечено капом поступления. */
  toolResultsTruncated: number
}

export function createMetrics(): ContextMetrics {
  return { compressionRuns: [], repeatToolCallAfterCompact: 0, hardThresholdHits: 0, summaryValidationFailures: 0, recallCount: 0, internalCalls: 0, toolResultsTruncated: 0 }
}

function noteCompression(metrics: ContextMetrics, stage: 1 | 2 | 3, tokensBefore: number, tokensAfter: number): void {
  metrics.compressionRuns.push({ stage, tokensBefore, tokensAfter, ratio: tokensBefore > 0 ? Number((tokensAfter / tokensBefore).toFixed(3)) : 1 })
  if (metrics.compressionRuns.length > 50) metrics.compressionRuns = metrics.compressionRuns.slice(-50)
}

/* ------------------------------------------------------------------------ *
 * Проверка выжимки и скриптовый запасной путь
 * ------------------------------------------------------------------------ */

/**
 * Дешёвые детерминированные проверки выжимки: история НИКОГДА не заменяется
 * непроверенной выжимкой (главный риск LLM-суммаризации на произвольном пуле).
 * Пути из блока должны быть в выжимке ЛИБО в заметке (она подмешивается после
 * сжатия) — требовать их все в тексте выжимки нельзя: на задаче с 30+ файлами
 * слабая модель провалила бы проверку навсегда.
 */
export function validateSummary(summary: string, replacedChars: number, pathsInBlock: string[], noteHasPaths: (p: string) => boolean, minRatio = 1): { ok: boolean; reason: string | null } {
  const text = summary.trim()
  if (!text.length) return { ok: false, reason: "выжимка пустая" }
  if (/^(извин|sorry|i (can|cannot|am unable)|не могу|как ии)/i.test(text)) return { ok: false, reason: "модель отказалась суммаризировать" }
  if (replacedChars > 0 && text.length >= replacedChars) return { ok: false, reason: `выжимка сжимает менее чем в ${minRatio}× (${text.length} из ${replacedChars})` }
  const lost = pathsInBlock.filter((p) => !text.includes(p) && !noteHasPaths(p))
  if (lost.length > 0) return { ok: false, reason: "lost-paths" }
  return { ok: true, reason: null }
}

/** Похожие на пути файлов токены текста (один проход, без возвратов регулярки на больших выводах). */
export function extractPaths(text: string): string[] {
  const out = new Set<string>()
  let start = 0
  let lastSeparator = -1
  let lastDot = -1
  let lastWord = -1
  const flush = (end: number) => {
    if (lastSeparator >= start && lastDot > lastSeparator + 1 && lastWord > lastDot) out.add(text.slice(start, end))
    start = end + 1
    lastSeparator = lastDot = lastWord = -1
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const word = code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95
    if (word) lastWord = i
    else if (code === 47 || code === 92) lastSeparator = i
    else if (code === 46) lastDot = i
    else if (code !== 45 && !(code === 58 && i === start + 1 && lastWord === start)) flush(i)
  }
  flush(text.length)
  return [...out]
}

/** Скриптовая выжимка, накопительная: прежние выжимки переносятся, свежая часть — structuralDigest. */
export function cumulativeScriptDigest(messages: ChatMessage[], maxChars = Infinity): string {
  const previous = messages.filter(message => message.economySummary === "worker-summary" || message.economySummary === "emergency-summary")
  let carry = previous.map(message => stripSummaryNote(message.content)).join("\n\n")
  const fresh = messages.filter(message => !previous.includes(message))
  let digest = structuralDigest(fresh)
  if (fresh.some(message => message.role === "user" || message.economyError)) {
    return [carry ? markPreviousSummary(carry) : "", digest].filter(Boolean).join("\n\n")
  }
  maxChars = Math.max(0, maxChars - (carry ? PREVIOUS.length : 0))
  if (carry.length + digest.length + 2 > maxChars) digest = digest.slice(0, Math.max(0, maxChars - carry.length - 2))
  while (carry.length + digest.length + 2 > maxChars && carry.includes("\n\n")) carry = carry.slice(0, carry.lastIndexOf("\n\n"))
  if (carry.length > maxChars) carry = carry.slice(0, maxChars)
  return [carry ? markPreviousSummary(carry) : "", digest].filter(Boolean).join("\n\n")
}

/* ------------------------------------------------------------------------ *
 * Порт роли: что движку нужно от сессии воркера
 * ------------------------------------------------------------------------ */

/** Сессия роли subagent глазами движка контекста (реализует WorkerSession). */
export interface WorkerContextPort {
  messages: ChatMessage[]
  readonly note: TaskStateNote | null
  readonly archive: HistoryArchive
  window: WorkerWindow
  readonly contextMetrics: ContextMetrics
  compressions: number
  compacted: boolean
  ladderRunning: boolean
  internalCallActive: boolean
  readonly iterations: number
  countTokensCooldown: number
  readonly client: WorkerLLMClient
  readonly physicalBudget: ContextBudget
  readonly policy: { readonly context: { readonly curve: ThresholdCurve; readonly worker: WorkerContextRow; readonly indexSkeletons: boolean; readonly clearAtLeast: number } }
  readonly runtime: { readonly economyProfile: ReturnType<typeof resolveTokenEconomy>; readonly codeIndex: CodeIndexToolSettings }
  readonly opts: {
    readonly signal: AbortSignal
    readonly toolCalling: "native" | "json-prompt"
    resolveMaxOutputTokens?: (promptTokens: number) => number
    maxOutputTokens: number
    readonly resolveTokenBudget?: () => number
    readonly onRequestStart?: (estimate: { neededPromptTokens: number; maxOutputTokens: number }) => void | Promise<void>
    readonly onRequestEnd?: () => void
    readonly onUsage?: (inputTokens: number, outputTokens: number) => void
  }
  readonly contextPolicy: ContextPolicyResult
  /** ARCH7 §3.3 (7.6): история сразу после последнего успешного сжатия (порог по росту). */
  retainedAfterCompaction?: number
  /** ARCH7 §2.6 (7.6): вывод хука SessionStart:compact заказчика — попадает в <state> воркера. */
  compactionContext?: string | undefined
  activeTools(): ToolDef[]
  historyTokens(): number
  stateText(): string | undefined
  requestSnapshot(growth?: number): ReturnType<ContextBudget["snapshot"]>
  pushLog(role: "system", text: string): void
  admittedComplete(options: CompleteOptions): Promise<WorkerCompletion>
  admittedClient(): WorkerLLMClient
  recordCompletionUsage(completion: WorkerCompletion, auxiliary?: boolean): void
  /** Выжимка середины (точка подмены в тестах); по умолчанию — summarizeWorkerMiddle. */
  summarizeMiddle(middle: ChatMessage[]): Promise<{ content: string; note: Record<string, unknown> } | null>
  /** Прогон сжатия (точка подмены в тестах); по умолчанию — compactWorkerContext. */
  runLadder(trigger: LadderTrigger): Promise<boolean>
}

/** Политика контекста роли: fixed/state/stale-токены + живая экономика кэша провайдера. */
export function workerPolicy(s: WorkerContextPort): ContextPolicyResult {
  const tools = s.opts.toolCalling === "native" ? s.activeTools() : []
  let staleEcon: StaleEconomics | undefined
  try {
    const rates = resolvedPricing(s.client.provider)
    const cacheNone = s.client.provider.promptCaching === false || capabilityProfile(s.client.provider).promptCache.mode === "none"
    staleEcon = { kRem: DEFAULT_STALE_ECONOMICS.kRem, readMult: rates.cacheReadMultiplier ?? .1, writeMult: rates.cacheWriteMultiplier ?? 1, pHit: cacheNone ? 0 : 1 }
  } catch { /* тестовый двойник без паспорта провайдера */ }
  // P1-08 / ARCH5: профиль настроек — тот же замороженный снимок, что у агента.
  return workerContextPolicy({
    messages: s.messages,
    tools,
    budget: s.physicalBudget,
    historyTokens: s.historyTokens(),
    stateTokens: estimateTextTokens(s.stateText() ?? ""),
    curve: s.policy.context.curve,
    settings: s.runtime.economyProfile,
    staleEcon,
    ...(s.retainedAfterCompaction !== undefined ? { retainedAfterCompaction: s.retainedAfterCompaction } : {}),
  })
}

/** Служебный LLM-вызов (выжимка): тот же допуск и пейсер, без рекурсии сжатия. */
async function internalCompletion(s: WorkerContextPort, messages: ChatMessage[], output: number, signal: AbortSignal): Promise<WorkerCompletion> {
  signal.throwIfAborted()
  s.internalCallActive = true
  let reserved = false
  try {
    reserved = true
    await s.opts.onRequestStart?.({ neededPromptTokens: summaryPromptTokens(messages), maxOutputTokens: output })
    signal.throwIfAborted()
    s.contextMetrics.internalCalls++
    const completion = await s.admittedComplete({ messages, signal, maxOutputTokens: output })
    s.recordCompletionUsage(completion)
    s.opts.onUsage?.(completion.usage.inputTokens, completion.usage.outputTokens)
    return completion
  } finally {
    try { if (reserved) s.opts.onRequestEnd?.() }
    finally { s.internalCallActive = false }
  }
}

/**
 * Выжимка середины ТОЙ ЖЕ моделью (map-reduce при нехватке окна). null —
 * выжимка недоступна (сбой/таймаут/окно): движок уходит на скриптовую.
 */
export async function summarizeWorkerMiddle(s: WorkerContextPort, middle: ChatMessage[]): Promise<{ content: string; note: Record<string, unknown> } | null> {
  try {
    const contextTokens = s.window.hardThreshold > 0 ? s.window.hardThreshold : s.physicalBudget.capabilities.maxContextTokens
    const previous = middle.filter(message => message.economySummary === "worker-summary").map(message => ({ ...message, content: markPreviousSummary(message.content) }))
    const messages = middle.filter(message => message.economySummary !== "worker-summary")
    if (!messages.length) return null
    const { targetShare, targetMin, targetMax } = s.policy.context.worker.summary
    const { summary } = await generateCumulativeSummary({
      messages, previous, contextTokens, summaryTarget: Math.min(targetMax, Math.max(targetMin, targetShare * s.contextPolicy.R)), signal: s.opts.signal,
      outputLimit: inputTokens => s.opts.resolveMaxOutputTokens?.(inputTokens) ?? s.client.provider.capabilities?.maxOutputTokens ?? s.opts.maxOutputTokens,
      generate: async (input, output, signal) => ({ completion: await internalCompletion(s, input, output, signal) }),
    })
    s.opts.signal.throwIfAborted()
    if (summary.structuralFallback) return null
    return { content: summary.content, note: summaryNote([summary]) }
  } catch {
    // Пропавший кусок map-reduce обесценивает всю выжимку, а не только этот кусок.
    return null
  }
}

/* ------------------------------------------------------------------------ *
 * Сжатие: физическая ступень → выжимка середины → скриптовая выжимка
 * ------------------------------------------------------------------------ */

/**
 * Один прогон сжатия; true — история реально уменьшилась. Охрана «одно сжатие
 * за раз» и «нет прогресса» (дальше — смена окна в delegate/service.ts).
 */
export async function compactWorkerContext(s: WorkerContextPort, trigger: LadderTrigger): Promise<boolean> {
  const reduced = await compactWorkerContextOnce(s, trigger)
  if (reduced) {
    // ARCH7 §2.6 (7.6): SessionStart:compact заказчика — ключевой контекст после сжатия (мягко).
    const store = browserPanelContext.getStore()
    const note = store?.hooks?.SessionStart?.length ? await runSessionStartCompactHooks(store.hooks, store.projectDir, s.opts.signal).catch(() => null) : null
    if (note) s.compactionContext = note
    // ARCH7 §3.3 (7.6): сохранённый префикс — база порога следующего сжатия.
    s.retainedAfterCompaction = s.historyTokens()
  }
  return reduced
}

async function compactWorkerContextOnce(s: WorkerContextPort, trigger: LadderTrigger): Promise<boolean> {
  const policy = s.contextPolicy
  if (trigger === "preflight-soft" && !policy.shouldCompact || trigger === "preflight-hard" && s.requestSnapshot().fits) return false
  if (s.ladderRunning || s.internalCallActive) return false
  s.ladderRunning = true
  const before = s.historyTokens()
  try {
    // Провайдерская компакция — общий вход движка (R9: прямых serverCompaction в воркере нет).
    if (policy.owner === "provider") {
      const stage = await runProviderCompactionStage({ client: s.admittedClient(), budget: s.physicalBudget, messages: s.messages, tools: s.activeTools(), signal: s.opts.signal, target: policy.R, onUsage: completion => s.recordCompletionUsage(completion, true) })
      if (stage.error !== undefined) s.pushLog("system", `[context] event=provider-degraded error=${String(stage.error)}`)
      else {
        if (stage.messages) { s.messages = stage.messages; if (s.historyTokens() <= policy.R) return true }
        if (s.requestSnapshot().fits) return !!stage.messages
      }
    }
    const stateTokens = estimateTextTokens(s.stateText() ?? "")
    // Скелеты компакции — единый провайдер скелета (кодовый индекс), как у сессии чата.
    const projectDir = browserPanelContext.getStore()?.projectDir
    const physical = runPhysicalStage({
      messages: s.messages,
      policy,
      count: messages => s.physicalBudget.estimate(messages, s.opts.toolCalling === "native" ? s.activeTools() : []) + stateTokens,
      messageCount: message => s.physicalBudget.countMessage(message),
      fitsHard: s.historyTokens() <= policy.L,
      hardOverflow: trigger === "context-400" || trigger === "preflight-hard",
      archive: message => { s.archive.put("pruned", `source:${sourceId(message)}`, JSON.stringify(message)) },
      // ARCH7 7.6 (долг 7.3): скелеты компакции — как у чата, только при включённом индексе.
      ...(projectDir && s.policy.context.indexSkeletons ? { codeOutline: skeletonProvider(projectDir, () => s.runtime.codeIndex).forCompaction } : {}),
      // ARCH7 7.6 (X1): маскирование пачками.
      ...(s.policy.context.clearAtLeast ? { clearAtLeast: s.policy.context.clearAtLeast } : {}),
    })
    // Терминальный выход физической ступени (stale-masking / cold-cache) — без
    // LLM-выжимки; ниже цели R после прунинга в выжимку тоже не идём.
    if (physical.applied) {
      s.messages = physical.messages
      const afterPrune = s.historyTokens()
      noteCompression(s.contextMetrics, 1, before, afterPrune)
      s.compacted = true
      s.pushLog("system", `сжатие ступень 1 (прунинг): ${physical.pruned} результатов инструментов → архив, ${before} → ${afterPrune} токенов (триггер: ${trigger})`)
      if (physical.terminal || s.historyTokens() <= policy.R) {
        s.compressions++
        return afterPrune < before
      }
    } else if (physical.terminal) {
      return false
    }
    return await summarizeMiddleBlock(s, trigger, before)
  } finally {
    s.ladderRunning = false
  }
}

/**
 * Выжимка среднего блока — МЕЖДУ защищённой головой (system + исходная
 * постановка задачи, дословно) и защищённым хвостом.
 */
async function summarizeMiddleBlock(s: WorkerContextPort, trigger: LadderTrigger, before: number): Promise<boolean> {
  const protectedIndices = protectedContext(s.messages)
  const head = s.messages.findIndex((_, index) => !protectedIndices.has(index))
  const nextProtected = s.messages.findIndex((_, index) => index > head && protectedIndices.has(index))
  const cut = alignHistoryCut(s.messages, nextProtected < 0 ? s.messages.length : nextProtected)
  // Нечего сжимать: голова + хвост сами больше окна → смена окна.
  if (head < 0 || cut <= head || !completeHistoryRange(s.messages, head, cut)) return s.historyTokens() < before
  const middle = s.messages.slice(head, cut)
  const replacedChars = middle.reduce((sum, m) => sum + (m.content?.length ?? 0) + JSON.stringify(m.toolCalls ?? []).length, 0)
  const pathsInBlock = extractPaths(middle.map((m) => m.content ?? "").join("\n")).filter(p => s.note?.filesChanged.includes(p))
  const beforeSummary = s.historyTokens()
  // Обновление заметки совмещено с выжимкой (малые rpm: один служебный вызов вместо двух).
  const combineNote = s.note !== null
  if (s.note) s.note.iterations = s.iterations
  let summary: string | null = null
  let stage: 2 | 3 = 2
  const attempts = s.policy.context.worker.summary.attempts
  for (let attempt = 0; attempt < attempts && summary === null; attempt++) {
    const candidate = await s.summarizeMiddle(middle)
    if (candidate === null || s.opts.signal.aborted) break
    const check = validateSummary(candidate.content, replacedChars, pathsInBlock, (p) => s.note ? renderNoteWithPaths(s.note, s.window.noteBudgetTokens).paths.includes(p) : false, 1)
    if (check.ok) {
      summary = candidate.content
      if (combineNote && s.note) mergeNoteFromLlm(s.note, candidate.note)
      break
    }
    s.contextMetrics.summaryValidationFailures++
    s.pushLog("system", `сжатие ступень 2: выжимка отклонена (${check.reason}), попытка ${attempt + 1}/${attempts}`)
  }
  if (s.opts.signal.aborted) return false
  if (summary === null) {
    // Скриптовая выжимка — локально, без API: упасть из-за окна не может.
    stage = 3
    summary = cumulativeScriptDigest(middle, replacedChars)
    s.pushLog("system", "сжатие ступень 3 (скриптовая выжимка): ступень 2 недоступна")
  }
  // Блок архива — только когда есть что архивировать (пустой блок открывал бы recall впустую, dt_1c051787).
  const archiveId = replacedChars > 0 ? s.archive.put("summarized", `история: ${middle.length} сообщений`, JSON.stringify(middle)) : null
  const replacement: ChatMessage[] = [
    ...s.messages.slice(0, head),
    {
      role: "user",
      content:
        `[СЖАТАЯ ИСТОРИЯ — ступень ${stage}] Выжимка ${middle.length} предыдущих сообщений. ` +
        (archiveId
          ? `Опирайся на неё как на контекст; оригинал в архиве: ${archiveId} (вернуть через ${RECALL_TOOL_NAME}).`
          : `Опирайся на неё как на контекст; архивировать было нечего — возвращать нечего.`) +
        `\n${summary}`,
      economySummary: "worker-summary",
      economyOriginals: middle,
    },
    ...s.messages.slice(cut),
  ]
  if (summaryPromptTokens(replacement) >= summaryPromptTokens(s.messages)) return s.historyTokens() < before
  s.messages = replacement
  s.compacted = true
  s.compressions++
  const after = s.historyTokens()
  noteCompression(s.contextMetrics, stage, beforeSummary, after)
  s.pushLog("system", `сжатие ступень ${stage}: ${middle.length} сообщений → выжимка, ${beforeSummary} → ${after} токенов (проход #${s.compressions}, триггер: ${trigger})`)
  return after < before
}

/* ------------------------------------------------------------------------ *
 * Пре-флайт перед каждым запросом
 * ------------------------------------------------------------------------ */

/** Д76: окно следует за живым остатком квоты — всегда от ПАСПОРТНОГО окна, иначе оно умело бы только сжиматься. */
function refreshWindow(s: WorkerContextPort): void {
  const resolve = s.opts.resolveTokenBudget
  if (!resolve) return
  const win = s.window.windowTokens
  if (win <= 0) return
  let budget: number | undefined
  try {
    budget = resolve()
  } catch {
    // Резолвер — диагностика, а не критический путь: остаёмся на прежнем окне.
    return
  }
  s.physicalBudget.setRequestLimit(budget)
  const next = workerWindow(win, s.policy.context.worker, typeof budget === "number" && Number.isFinite(budget) ? budget : undefined)
  if (next.contextTokens !== s.window.contextTokens) {
    s.pushLog(
      "system",
      next.budgetLimited
        ? `контекст: рабочее окно урезано до ~${next.contextTokens} токенов по остатку квоты ` +
            `(окно модели ${win})${next.budgetBelowFloor ? "; остаток ниже разумного минимума — держим пол" : ""}`
        : `контекст: рабочее окно возвращено к окну модели (${next.contextTokens} токенов)`,
    )
  }
  s.window = next
}

/** Точный подсчёт токенов провайдером: у официальных API, у границы окна или раз в N итераций. */
async function refreshExactCount(s: WorkerContextPort, policy: ContextPolicyResult): Promise<void> {
  const { hosts, everyIterations, cooldownMs } = s.policy.context.worker.exactCount
  if (!s.client.countTokens || Date.now() <= s.countTokensCooldown || s.client.provider.accountAuth === "chatgpt" || !hosts.includes(new URL(s.client.provider.baseUrl).hostname)) return
  const tokens = s.historyTokens()
  if (!(tokens >= policy.T - 2 * policy.S && tokens <= policy.L || s.iterations % everyIterations === everyIterations - 1)) return
  try { s.physicalBudget.recordExact(s.messages, s.activeTools(), await s.client.countTokens({ messages: s.messages, tools: s.activeTools(), signal: s.opts.signal })) }
  catch (error) { if (error instanceof ProviderError && error.status === 429) s.countTokensCooldown = Date.now() + cooldownMs; s.pushLog("system", `[context] event=count-unavailable error=${String(error)}`) }
}

/**
 * Пре-флайт ДО каждого запроса: ниже порога — как есть; выше — сжатие
 * превентивно; не влезает после hardPasses проходов — ContextOverflowError
 * БЕЗ HTTP-запроса (context-400 провайдера остаётся страховкой).
 */
export async function prepareWorkerContext(s: WorkerContextPort): Promise<void> {
  refreshWindow(s)
  await refreshFileObservations(s.messages)
  const policy = s.contextPolicy
  await refreshExactCount(s, policy)
  if (policy.shouldCompact) await s.runLadder("preflight-soft")
  let snapshot = s.requestSnapshot()
  for (let attempt = 0; attempt < s.policy.context.worker.hardPasses && !snapshot.fits; attempt++) {
    s.contextMetrics.hardThresholdHits++
    const before = s.historyTokens()
    if (!await s.runLadder("preflight-hard") || s.historyTokens() >= before) throw new ContextOverflowError("Недостаточно места для защищённого контекста. Сожмите контекст или уменьшите вложения.", before, snapshot.inputLimit)
    snapshot = s.requestSnapshot()
  }
  if (!snapshot.fits) {
    // Д76: остаток квоты ниже пола — задача не влезет физически; честная
    // ошибка квоты вместо бессмысленных проходов сжатия.
    if (s.window.budgetBelowFloor) {
      s.pushLog("system", "контекст: остаток квоты эндпоинта ниже разумного минимума — задача останавливается с ошибкой квоты")
      throw new ContextOverflowError(`Остаток токеновой квоты эндпоинта ниже разумного минимума (меньше ${s.policy.context.worker.window.minEffective}): сжатие уже не поможет. Дождитесь сброса квоты, смените модель или расширьте пул.`, s.historyTokens(), snapshot.inputLimit)
    }
    throw new ContextOverflowError("Недостаточно места после двух попыток сжатия. Нажмите «Сжать контекст» или уменьшите вложения.", s.historyTokens(), snapshot.inputLimit)
  }
}
