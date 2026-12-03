/**
 * Дочерний воркер делегирования (§5.3) — АДАПТЕР роли «subagent» над общим
 * исполняемым конвейером (ARCH5 §3.3.2).
 *
 * WorkerSession держит историю задачи и прогоняет её через LLM до финального
 * JSON-отчёта. Один run() = одна «попытка» (до отчёта, лимита итераций или
 * таймаута); между попытками сервис добавляет фидбек верификации (addFeedback).
 *
 * Второго параллельного рантайма нет: порядок фаз и счётчик итераций — общий
 * step-kernel главного агента (agent/core/step-kernel.ts); каждая фаза —
 * общие службы ядра:
 *   PREPARE_CONTEXT  — ContextEngine, профиль worker (agent/core/context-engine-worker.ts:
 *                      prepareWorkerContext / compactWorkerContext, ARCH7 7.3);
 *   ADMIT + CALL_LLM — agent/core/turn-transport.ts (completeWithAdmission:
 *                      PreparedRequest + admitNetworkAttempt + дочерний UsageLedger);
 *   EXECUTE/INGEST   — delegate/worker-tools.ts (ToolCatalog + toolAccessDenial,
 *                      общий Skeleton Guard, ingestToolResult, loop-guard v3);
 *   EVALUATE_REPLY   — delegate/worker-report.ts (контракт JSON-отчёта).
 * Параметры роли заморожены при создании сессии (снимок настроек + политика, R8/R8+).
 */
import { randomUUID } from "node:crypto"
import type { WorkerLogEntry } from "./types"
import { WORKER_LOG_TEXT_MAX } from "./types"
import type { DelegateHost } from "./host"
import { filterWriteToolsForWorker, WORKER_WRITE_ALLOWLIST, WRITE_TOOL_RE } from "./file-edits"
import { type CompleteOptions, type WorkerLLMClient, parseJsonPromptToolCall, ProviderError } from "./llm-client"
import type { ChatMessage, ToolCall, ToolDef, WorkerCompletion } from "../protocol"
import { filterToolsForVision } from "./vision"
import { ContextOverflowError, type ContextMetrics, type LadderTrigger, type WorkerWindow, compactWorkerContext, createMetrics, prepareWorkerContext, summarizeWorkerMiddle, workerPolicy, workerWindow } from "../agent/core/context-engine-worker"
import { HistoryArchive } from "../agent/core/history-archive"
import { type TaskStateNote, createNote, noteStateText } from "../agent/core/task-state-note"
import { completionCost } from "./pricing"
import { budgetForProvider, type ContextBudget } from "../agent/context-budget"
import type { ContextPolicyResult } from "../agent/context-policy"
import { buildWorkerSystemPrompt, buildWorkerUserPrompt, callWorkerToolDef, recallToolDef, RECALL_TOOL_NAME, CALL_WORKER_TOOL_NAME } from "./worker-prompt"
import { contextStorage, type ContextStorage } from "../agent/context-artifacts"
import { estimateTextTokens } from "../agent/token-estimate"
import { newLoopGuardState, beginLoopGuardRequest } from "../agent/loop-guard"
import { reasoningMessageFields } from "./capabilities/round-trip"
import { isRequestAdmissionError } from "./request-admission"
import { completeWithAdmission, withLedgerCompaction } from "../agent/core/turn-transport"
import { UsageLedger, emptyLedgerState } from "../agent/core/usage-ledger"
import type { SharedRuntimeSettings } from "../agent/core/turn-config"
import { readSettingsSnapshot } from "../agent/core/policy/settings-snapshot"
import { buildWorkerPolicy, type WorkerTurnPolicy } from "../agent/core/policy/build"
import { workerModeOf } from "../agent/core/policy/mode"
import { runStepLoop, CONTINUE, done, type StepOutcome, type StepReply } from "../agent/core/step-kernel"
import { appendWorkerBatchHooks, executeWorkerCall, prefetchWorkerReads } from "./worker-tools"
import { evaluateWorkerReply } from "./worker-report"
import type { WorkerAttempt, WorkerSessionOptions } from "./worker-types"
import { workerCacheScope } from "../defaults/cache-scope"

// Обратная совместимость внешних импортов (переехали в worker-prompt.ts / worker-types.ts):
export { RECALL_TOOL_NAME, CALL_WORKER_TOOL_NAME }
export type { WorkerAttempt, WorkerSessionOptions } from "./worker-types"

/* Д69: усечение одного сообщения в логе диалога (§9) — полный предел WORKER_LOG_TEXT_MAX из types
 * (ARCH7 R8+ (в): читается в момент записи, а не копией при загрузке модуля). */

/** Ответ модели итерации (EVALUATE_REPLY получает полный completion). */
type WorkerReply = StepReply & { completion: WorkerCompletion }

export class WorkerSession {
  /* --- Состояние роли. Поля открыты фазам delegate/worker-*.ts (@internal):
   *     внешний контракт — методы и счётчики ниже. ------------------------- */
  /** @internal */ messages: ChatMessage[] = []
  /** @internal ТЗ-c22 (B-15b): loop-guard v3 — общий с агентом автомат. */
  readonly loopGuard = newLoopGuardState()
  /** @internal */ loopGuardStopped = false
  /** @internal Skeleton Guard: файлы, чьё оглавление уже отдано (повтор — полный текст). */
  readonly skeletonIntercepted = new Set<string>()
  /** @internal */ readonly skeletonGuardCache = new Map<string, { lineCount: number; outline: string } | null>()
  /** @internal Замороженные параметры роли (ARCH5 R8): настройки и эксперименты. */
  readonly runtime: SharedRuntimeSettings
  /** @internal ARCH6 §4.2 / ARCH7 7.3: политика роли subagent (кривая — autoCompressHistory, профиль — CONTEXT_TABLE.worker). */
  readonly policy: WorkerTurnPolicy
  /** @internal Whitelist задачи (после отсева записи ДЕ26 и vision-фильтра). */
  tools: ToolDef[]
  /** @internal Ступень 0: внешняя память задачи. */
  note: TaskStateNote | null
  /** @internal Архив вырезанного контекста (обратимость сжатия через recall). */
  readonly archive: HistoryArchive
  /** @internal */ readonly artifactScope: string
  /** @internal */ readonly storage: ContextStorage
  /** @internal */ countTokensCooldown = 0
  /** @internal */ recallCounts = new Map<string, number>()
  /** @internal Окно текущего эндпоинта (профиль worker); пересчитывается в setClient() и по остатку квоты. */
  window: WorkerWindow
  /** @internal Мьютекс «одно сжатие за раз». */ ladderRunning = false
  /** @internal Идёт служебный вызов — сжатие внутри сжатия невозможно. */ internalCallActive = false
  /** @internal Подписи вызовов (repeat-метрика и детект фабрикации Д49). */ toolCallSignatures = new Set<string>()
  /** @internal Роутер: сколько раз уже звал воркеров. */ workerCalls = 0
  /** @internal История хоть раз сжималась. */ compacted = false
  /** @internal ARCH5 (V39-06): дочерний журнал расходов задачи (потолок — agent_input_budget). */
  readonly ledger: UsageLedger
  private physicalContextBudget?: ContextBudget
  private readonly baseSystemPrompt: string
  /** Пустых ответов провайдера ПОДРЯД (серия, а не разрозненные осечки). */
  private emptyResponses = 0
  private ttftMsSum = 0
  private ttftCount = 0

  /* --- Внешний контракт: счётчики задачи (service.ts) --------------------- */
  readonly visionDowngraded: boolean
  iterations = 0
  tokensIn = 0
  tokensOut = 0
  cacheReadInputTokens = 0
  cacheCreationInputTokens = 0
  reasoningTokens = 0
  cacheSavings = 0
  cost = 0
  /** Суммарное время генерации LLM (мс) — только complete(), без инструментов. */
  genMs = 0
  artifacts: Record<string, string> = {}
  toolResultChars = 0
  toolResultTokens = 0
  /** Сколько раз история сжималась лестницей К1. */
  compressions = 0
  /** Лимиты x-ratelimit-* последнего ответа (§2.5); undefined — провайдер не отдаёт. */
  lastRateLimits: WorkerCompletion["rateLimits"] | undefined = undefined
  /** Метрики деградации контекста (per-session). */
  readonly contextMetrics: ContextMetrics = createMetrics()

  constructor(
    /** @internal */ public client: WorkerLLMClient,
    /** @internal */ readonly host: DelegateHost,
    /** @internal */ readonly opts: WorkerSessionOptions,
  ) {
    this.runtime = readSettingsSnapshot()
    this.policy = buildWorkerPolicy(workerModeOf(opts), this.runtime)
    // Запись — только однофайловыми операциями с явным путём (ДЕ26), до vision-фильтра.
    const writeGated = filterWriteToolsForWorker(this.host.resolveToolDefs(opts.request.tools ?? []))
    const filtered = filterToolsForVision(writeGated.defs, (n) => this.host.isScreenshotTool(n), opts.visionMode)
    this.tools = filtered.defs
    this.visionDowngraded = filtered.downgraded
    this.window = workerWindow(opts.contextTokens ?? 0, this.policy.context.worker)
    this.ledger = new UsageLedger(emptyLedgerState(`child:${opts.sessionId ?? opts.taskId ?? randomUUID()}`), () => ({ inputTokens: this.opts.maxInputTokens ?? null, cost: null }))
    this.archive = new HistoryArchive(opts.sessionId)
    this.artifactScope = `worker_${opts.sessionId ?? randomUUID()}`.replace(/[^\w-]/g, "_")
    this.storage = contextStorage(this.artifactScope)
    this.note = createNote(opts.request.task ?? "")
    // §5.0/§5.1: инструкция профиля — часть базового системного промпта.
    // recall не выдаётся заранее: состав пересчитывается в activeTools() (dt_c10f1f55).
    const basePrompt = buildWorkerSystemPrompt({ router: !!opts.router, toolCalling: opts.toolCalling, tools: this.tools, activeTools: this.activeTools(), visionHint: filtered.promptHint })
    this.baseSystemPrompt = opts.profileInstruction ? `${basePrompt}\n\n${opts.profileInstruction}` : basePrompt
    this.messages.push({ role: "system", content: this.baseSystemPrompt })
    this.messages.push({ role: "user", content: buildWorkerUserPrompt(opts.request) })
    this.pushLog("system", this.messages[0].content)
    this.pushLog("user", this.messages[1].content)
    if (writeGated.dropped.length > 0) {
      this.pushLog("system", `Инструменты записи вне политики отсеяны (${writeGated.dropped.length}): ${writeGated.dropped.join(", ")}. Запись доступна через ${WORKER_WRITE_ALLOWLIST.join(", ")}.`)
    }
    if (writeGated.droppedUnsafe.length > 0) {
      this.pushLog("system", `Консольные инструменты воркеру недоступны (${writeGated.droppedUnsafe.length}): ${writeGated.droppedUnsafe.join(", ")}. Проверку тестами и сборкой выполняет верификатор.`)
    }
  }

  /** Средний TTFT сессии (мс). 0 — стрим ни разу не измерялся. */
  get ttftMs(): number {
    return this.ttftCount > 0 ? Math.round(this.ttftMsSum / this.ttftCount) : 0
  }

  /** @internal Физический бюджет окна текущего эндпоинта (лениво, сбрасывается в setClient). */
  get physicalBudget(): ContextBudget {
    return this.physicalContextBudget ??= budgetForProvider(this.client.provider, this.opts.contextTokens || this.client.provider.capabilities.maxContextTokens, this.opts.maxOutputTokens)
  }

  /** @internal Политика контекста — единый канал ContextEngine (R3). */
  get contextPolicy(): ContextPolicyResult {
    return workerPolicy(this)
  }

  /** @internal Снимок окна для следующего запроса (с телом провайдера). */
  requestSnapshot(growth = 0) {
    const ephemeralState = this.stateText()
    const body = this.client.previewBody?.({ messages: this.messages, tools: this.opts.toolCalling === "native" ? this.activeTools() : undefined, maxOutputTokens: this.physicalBudget.outputNeed, ephemeralState })
    return this.physicalBudget.snapshot(this.historyTokens(), { growth, body, images: this.messages.flatMap(message => message.images ?? []) })
  }

  /** @internal Учёт usage ответа (служебные вызовы не калибруют окно). */
  recordCompletionUsage(completion: WorkerCompletion, auxiliary = false): void {
    if (!this.internalCallActive && !auxiliary) this.physicalBudget.observe(this.messages, this.opts.toolCalling === "native" ? this.activeTools() : [], { ...completion, usage: { ...completion.usage, inputTokens: Math.max(0, completion.usage.inputTokens - estimateTextTokens(this.stateText() ?? "")) } })
    this.tokensIn += completion.usage.inputTokens
    this.tokensOut += completion.usage.outputTokens
    this.cacheReadInputTokens += completion.usage.cacheReadInputTokens ?? 0
    this.cacheCreationInputTokens += completion.usage.cacheCreationInputTokens ?? 0
    this.reasoningTokens += completion.usage.reasoningTokens ?? 0
    this.cacheSavings += completion.cacheSavings ?? 0
    this.cost += completion.cost ?? completionCost(completion.usage, this.client.provider)
  }

  /** @internal Схемы стабильны байт-в-байт; недоступная операция отвечает ошибкой инструмента. */
  activeTools(): ToolDef[] {
    // ARCH7 7.6: свой recall воркера (архив сессии) — хабовый recall из whitelist не дублируется.
    const tools = [...this.tools.filter(tool => tool.name !== RECALL_TOOL_NAME), recallToolDef()]
    if (this.opts.router) tools.push(callWorkerToolDef(this.opts.router.maxSubtasksPerCall))
    return tools
  }

  /**
   * Смена LLM-клиента (ротация пары при 429, §A.2.2): история сохраняется.
   * Д74: окно и резолвер брони пересчитываются под новую модель.
   */
  setClient(client: WorkerLLMClient, contextTokens?: number, maxOutputTokens?: number, resolveMaxOutputTokens?: (promptTokens: number) => number): void {
    this.client = client
    this.physicalContextBudget = undefined
    if (typeof maxOutputTokens === "number" && maxOutputTokens > 0) this.opts.maxOutputTokens = maxOutputTokens
    if (resolveMaxOutputTokens) this.opts.resolveMaxOutputTokens = resolveMaxOutputTokens
    if (typeof contextTokens === "number" && contextTokens > 0) {
      this.opts.contextTokens = contextTokens
      this.window = workerWindow(contextTokens, this.policy.context.worker)
    }
  }

  /** Д74: бронь под ответ СЛЕДУЮЩЕГО запроса — от живого размера истории (≤ плановой). */
  private effectiveMaxOutputTokens(promptTokens: number): number {
    const resolved = this.opts.resolveMaxOutputTokens?.(promptTokens)
    const snapshot = this.physicalBudget.snapshot(promptTokens)
    const output = Math.min(snapshot.maxOutputTokens, typeof resolved === "number" && Number.isFinite(resolved) ? resolved : this.opts.maxOutputTokens)
    if (output < snapshot.Oneed) throw new ContextOverflowError("Нет физического места для нужного вывода", promptTokens, snapshot.inputLimit)
    return output
  }

  /** Фидбек верификации перед новой попыткой (§7). */
  addFeedback(text: string): void {
    this.messages.push({ role: "user", content: text })
    this.pushLog("user", text)
  }

  /** ДЕ25: прошлые результаты write-инструментов помечаются откаченными (история ≡ диск). */
  markRolledBack(paths: string[]): void {
    if (paths.length === 0) return
    const marker = "[ОТКАЧЕНО: правка отменена, файл возвращён в исходное состояние]"
    for (const m of this.messages) {
      if (m.role !== "tool" || !m.toolName || !WRITE_TOOL_RE.test(m.toolName) || m.content.includes(marker)) continue
      m.content = `${m.content}\n${marker}`
    }
  }

  /** @internal Д69: запись журнала задачи (при усечении сообщается исходная длина). */
  pushLog(role: WorkerLogEntry["role"], text: string, tool?: string): void {
    const entry: WorkerLogEntry = { role, text: text.slice(0, WORKER_LOG_TEXT_MAX), at: Date.now(), tool }
    if (text.length > WORKER_LOG_TEXT_MAX) entry.fullChars = text.length
    this.opts.onLog?.(entry)
  }

  /** @internal Д69: намерение вызвать инструмент — отдельная запись с аргументами. */
  pushToolCallLog(call: ToolCall): void {
    let args: string
    try { args = JSON.stringify(call.arguments ?? {}, null, 1) } catch { args = "(аргументы не сериализуются)" }
    const entry: WorkerLogEntry = { role: "tool_call", text: `вызов ${call.name}`, at: Date.now(), tool: call.name, args: args.slice(0, WORKER_LOG_TEXT_MAX) }
    if (args.length > WORKER_LOG_TEXT_MAX) entry.fullChars = args.length
    this.opts.onLog?.(entry)
  }

  /** Только чтение: поверхностные копии живой истории (инварианты сжатия извне). */
  historySnapshot(): ReadonlyArray<Readonly<ChatMessage>> {
    return this.messages.map((m) => ({ ...m }))
  }

  /** Размер истории в символах (content + аргументы вызовов + 4400 на изображение, Д48). */
  historyChars(): number {
    let n = 0
    for (const m of this.messages) {
      n += m.content?.length ?? 0
      if (m.toolCalls) for (const c of m.toolCalls) n += c.name.length + JSON.stringify(c.arguments ?? {}).length
      if (m.images) n += m.images.length * 4400
    }
    return n
  }

  /** К3: размер ЖИВОЙ истории в токенах — источник оценки для fits(). */
  historyTokens(): number {
    return this.physicalBudget.estimate(this.messages, this.opts.toolCalling === "native" ? this.activeTools() : []) + estimateTextTokens(this.stateText() ?? "")
  }

  /** @internal Эфемерный <state> заметки задачи (доля и потолок — CONTEXT_TABLE.worker.note). */
  stateText(): string | undefined {
    const note = noteStateText(this.note, () => this.physicalBudget.snapshot(0).inputLimit)
    // ARCH7 §2.6 (7.6): вывод хука SessionStart:compact заказчика — после сжатия истории воркера.
    if (!this.compactionContext) return note
    const extra = `Контекст после сжатия (хук проекта SessionStart:compact): ${this.compactionContext}`
    return note ? `${note}\n${extra}` : extra
  }
  /** @internal ARCH7 §2.6 (7.6): вывод хука SessionStart:compact (см. compactWorkerContext). */
  compactionContext: string | undefined
  /** Заметка о состоянии задачи. */
  get stateNote(): TaskStateNote | null { return this.note }
  /** Архив вырезанного контекста (recall из тестов/диагностики). */
  get historyArchive(): HistoryArchive { return this.archive }

  /** @internal ADMIT_REQUEST + CALL_LLM: общий допуск каждой попытки (V39-06/09). */
  admittedComplete(options: CompleteOptions): Promise<WorkerCompletion> {
    return completeWithAdmission(this.client, options, { ledger: this.ledger, channel: "child", structural: "always" })
  }

  /** @internal Клиент с тем же допуском — для серверного сжатия. */
  admittedClient(): WorkerLLMClient {
    const compact = withLedgerCompaction(this.client, this.ledger, "child")
    return { ...this.client, complete: options => this.admittedComplete(options), ...(compact ? { compact } : {}) }
  }

  /** @internal Выжимка середины истории (точка подмены в тестах). */
  summarizeMiddle(middle: ChatMessage[]): Promise<{ content: string; note: Record<string, unknown> } | null> {
    return summarizeWorkerMiddle(this, middle)
  }

  /** Прогон сжатия ContextEngine (физическая ступень → выжимка → скриптовая выжимка). true — история реально уменьшилась. */
  runLadder(trigger: LadderTrigger): Promise<boolean> {
    return compactWorkerContext(this, trigger)
  }

  /** К2 шаг 2(а): принудительное сжатие по context-400 (false — сжимать нечего → свитч окна). */
  compressForOverflow(): Promise<boolean> {
    return this.runLadder("context-400")
  }

  /**
   * Прогон диалога до финального JSON / лимита итераций — ОБЩИЙ step-kernel.
   * Лимит итераций — НА ПОПЫТКУ; this.iterations копится по всей задаче.
   * Бросает ProviderError на сбое API (лестница ретраев/эскалации — service.ts).
   */
  run(): Promise<WorkerAttempt> {
    const flags = { json: false, fabrication: false, contract: false }
    return runStepLoop<WorkerAttempt, WorkerReply>(this.opts.maxIterations, {
      beginRequest: () => beginLoopGuardRequest(this.loopGuard),
      guard: async () => {
        if (this.opts.signal.aborted) throw new Error("aborted")
        // Пре-флайт ContextEngine — основной триггер сжатия (ContextOverflowError → К2(б)).
        await prepareWorkerContext(this)
        return null
      },
      request: () => this.requestModel(),
      evaluateText: async reply => {
        if (reply.completion.text.trim() === "" && !reply.completion.reasoning) return this.onEmptyReply()
        this.emptyResponses = 0
        return evaluateWorkerReply(this, reply.completion, flags)
      },
      executeTools: async reply => {
        this.messages.push({ role: "assistant", content: reply.text, toolCalls: reply.toolCalls, ...reasoningMessageFields(reply.completion) })
        if (reply.text) this.pushLog("assistant", reply.text)
        // ТЗ-c22 (B-15c): read-only префикс батча — параллельно, исполнение — по порядку.
        const prefetched = await prefetchWorkerReads(this, reply.toolCalls)
        for (const call of reply.toolCalls) await executeWorkerCall(this, call, prefetched.get(call.id))
      // ARCH7 §2.6 (7.6): PostToolBatch заказчика — один прогон после пачки, вывод — к последнему результату.
      await appendWorkerBatchHooks(this, reply.toolCalls)
        // ТЗ-c22 (B-15b): loop-guard остановил задачу — управление лестнице сервиса.
        if (this.loopGuardStopped) throw new ProviderError("loop-guard: воркер зациклился на повторяющемся вызове без продвижения", 502, null, undefined, "generic")
        return CONTINUE
      },
      exhausted: () => ({ report: null, summary: "", jsonError: null, budgetExhausted: true }),
    })
  }

  /**
   * ARCH7 §3.3 (этап 7.6b): область кэша префикса воркера — задача (taskId), иначе
   * сессия; префикс "worker:" не пересекается с ключами чатов (chatId).
   */
  private cacheScope(): string | undefined {
    return workerCacheScope(this.opts.taskId, this.opts.sessionId)
  }

  /** ADMIT_REQUEST → CALL_LLM итерации (пейсер Н9, бронь Д74, потолок входа V39-06). */
  private async requestModel(): Promise<{ kind: "reply"; reply: WorkerReply } | StepOutcome<WorkerAttempt>> {
    this.iterations++
    const neededPromptTokens = this.historyTokens()
    const maxOutputTokens = this.effectiveMaxOutputTokens(neededPromptTokens)
    const budgetExhausted = done<WorkerAttempt>({ report: null, summary: "", jsonError: null, budgetExhausted: true })
    // ТЗ V39-06: запрос сверх резерва родителя не начинается.
    if (this.opts.maxInputTokens !== undefined && this.tokensIn + neededPromptTokens > this.opts.maxInputTokens) {
      this.iterations--
      return budgetExhausted
    }
    // Н9 п.2/п.3: сервис выдерживает минутный пейсер/tpm-паузу ДО запроса.
    await this.opts.onRequestStart?.({ neededPromptTokens, maxOutputTokens })
    const genStart = Date.now()
    let completion: WorkerCompletion
    try {
      completion = await this.admittedComplete({
        messages: this.messages,
        // ARCH7 §3.3 (этап 7.6b): ключ кэша префикса, как у чата (prompt_cache_key = chatId):
        // у воркера — задача, общая для всех её попыток (ретрай и ротация эндпоинта).
        ...(this.cacheScope() ? { cacheKey: this.cacheScope() } : {}),
        tools: this.opts.toolCalling === "native" ? this.activeTools() : undefined,
        signal: this.opts.signal,
        maxOutputTokens,
        contextBudget: this.physicalBudget.snapshot(this.historyTokens(), { growth: this.contextPolicy.S }),
        contextPolicy: this.contextPolicy,
        ephemeralState: this.stateText(),
        onFirstEvent: this.opts.onFirstStreamEvent,
      })
    } catch (error) {
      // ARCH5 (V39-06): отказ дочернего журнала ДО транспорта — budget_exhausted, не ротация.
      if (isRequestAdmissionError(error) && error.code === "budget") {
        if (!error.sentAttempts) this.iterations--
        this.pushLog("system", `запрос не отправлен: ${error.message}. ${this.ledger.summary()}`)
        return budgetExhausted
      }
      throw error
    } finally {
      // Н9: резерв in-flight освобождается парно к onRequestStart (успех/ошибка/abort).
      this.opts.onRequestEnd?.()
    }
    // Время генерации: стрим-замер (первый→последний токен), иначе wall-clock.
    const streamGen = completion.timing.genMs
    this.genMs += streamGen !== null && streamGen > 0 ? streamGen : Date.now() - genStart
    if (completion.timing.ttftMs !== null && completion.timing.ttftMs >= 0) { this.ttftMsSum += completion.timing.ttftMs; this.ttftCount++ }
    this.recordCompletionUsage(completion)
    // Н2: токены учитываются ПО ФАКТУ итерации (tpm + окно квоты).
    this.opts.onUsage?.(completion.usage.inputTokens, completion.usage.outputTokens)
    if (completion.rateLimits) this.lastRateLimits = { ...this.lastRateLimits, ...completion.rateLimits }
    // Рассуждение — в журнал задачи, но НЕ в историю диалога.
    if (completion.reasoning) this.pushLog("reasoning", completion.reasoning)
    // Нативные tool-calls либо распарсенный из текста (json-prompt).
    const jpCall = this.opts.toolCalling === "json-prompt" && completion.toolCalls.length === 0 ? parseJsonPromptToolCall(completion.text) : null
    const toolCalls: ToolCall[] = completion.toolCalls.length > 0 ? completion.toolCalls : jpCall ? [jpCall] : []
    return { kind: "reply", reply: { text: completion.text, toolCalls, completion } }
  }

  /**
   * Пустой ответ провайдера (HTTP 200 без текста и вызовов) — сбой НА СТОРОНЕ
   * провайдера (dt_ef3c571d): одну осечку прощаем, на второй подряд — 502, и
   * лестница service.ts меняет пару/провайдера, а не клевещет на модель.
   */
  private onEmptyReply(): StepOutcome<WorkerAttempt> {
    this.emptyResponses++
    if (this.emptyResponses >= 2) {
      throw new ProviderError(`Провайдер вернул пустой ответ ${this.emptyResponses} раза подряд (HTTP 200, ни текста, ни вызовов инструментов)`, 502, null, undefined, "empty-response")
    }
    this.pushLog("system", "пустой ответ провайдера — повтор итерации без ре-промпта")
    return CONTINUE
  }
}
