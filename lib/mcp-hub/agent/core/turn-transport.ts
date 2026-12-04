import crypto from "node:crypto"
import type { CompleteOptions, WorkerLLMClient } from "../../delegate/llm-client"
import type { ChatMessage, ToolDef, WorkerCompletion } from "../../protocol"
import type { ContextBudget } from "../context-budget"
import type { PrepareIterationResult } from "./context-engine"
import { completionCost, equivalentInputTokens, inputCost, resolvedPricing } from "../../delegate/pricing"
import { normalizeUsage } from "../../delegate/capabilities/usage-normalizer"
import { recordContextEvent, recordContextUsage, recordProviderContextEffects } from "../context-journal"
import { cacheDeadlines, lastContextRequests } from "../context-request-clock"
import { effectiveCacheTtlSeconds } from "../../delegate/capabilities/cache-policy"
import { type EconomyMetrics, readEconomyMetrics, saveEconomyMetrics } from "../token-economy-store"
import { messagesTokens, restoreEconomyMessages } from "../token-economy"
import type { ActiveRun, AgentEvent, EndpointLease } from "../session-types"
import { freezePreparedRequest, admitNetworkAttempt, type AttemptAdmissionState } from "./prepared-request"
import type { LedgerChannel, UsageLedger } from "./usage-ledger"
import { isRequestAdmissionError } from "../../delegate/request-admission"
import { supportsReasoningEffort } from "../../delegate/reasoning-options"
import { LocalQuotaWaitError } from "../../delegate/request-accounting"
import { requestBlocks } from "../request-preview"
import { imageDimsFromBase64, visionTokensFor } from "../image-dims"
import { getChatMetadata } from "../store"
import { raceAbort } from "../session-utils"

/**
 * ARCH5 §3.1 (ось 4): бюджет и транспорт — UsageLedger + PreparedRequest +
 * admitNetworkAttempt на КАЖДУЮ сетевую попытку (main / auxiliary / child).
 * Вынесено из session.ts: одна реализация для основного запроса хода,
 * служебных запросов (сводка/надзиратель/vision) и серверного сжатия.
 * Ось 4 не принимает решений о завершении цели и не меняет состав запроса
 * после review пользователя.
 */

export interface TransportPort {
  emit(run: ActiveRun, event: AgentEvent): void
  logger: { warn: (message: string) => void }
}

function costOf(completion: WorkerCompletion, client: WorkerLLMClient): number | null {
  try {
    return completion.cost ?? (client.provider.freeTokens ? 0 : client.provider.pricing ? completionCost(completion.usage, client.provider) : null)
  } catch {
    return null
  }
}

function meterComplete(run: ActiveRun, completion: WorkerCompletion, client: WorkerLLMClient, auxiliary: boolean, emit?: (run: ActiveRun, event: AgentEvent) => void, options?: CompleteOptions): void {
  // P1-01: взвешенный вход — по тарифу этой аренды (provider×model).
  let equivalentInput: number | undefined
  try { equivalentInput = equivalentInputTokens(completion.usage, client.provider) } catch { equivalentInput = undefined }
    const hadRequestsBefore = run.usageMeter.countedMainRequests()
  if (!run.finished) run.usageMeter.complete({ ...completion, cost: costOf(completion, client) ?? undefined }, auxiliary, equivalentInput)
  // S21, Д3: событие request-usage — НА КАЖДЫЙ физический запрос к провайдеру,
  // ровно одна точка испускания (сюда сходятся main/aux запросы хода после
  // нормализации usage; воркер-делегирования идут своим каналом и сюда не
  // попадают — это осознанно: стенд меряет ход, а не делегирование).
  // kind: auxiliary-запросы — "auxiliary"; в рамках хода первый учтённый
  // запрос — "first", автопродолжение хода — "auto-continuation" (turnKind),
  // остальные — "tool-round". Д8: фактический провайдер/модель (после
  // ротации) — именно они нужны стенду для кэш-коэффициентов (дефект s20:
  // коэффициенты google при фактически обслуживавшем nvidia).
  if (emit) {
    const isFirst = !auxiliary && hadRequestsBefore === 0
    const kind: "first" | "tool-round" | "auto-continuation" | "auxiliary" =
      auxiliary ? "auxiliary"
      : run.turnKind === "auto-continue" ? (isFirst ? "auto-continuation" : "tool-round")
      : isFirst ? "first" : "tool-round"
    // S21, Д22: фактическое усилие рассуждений запроса и признак поддержки
    // из профиля модели (provider.models[].reasoningOptions) — стенд X7
    // проверяет, что фактическая модель-заместитель вообще принимает усилие;
    // нет → reasonCode "not-applicable-model", а не «нужно больше данных».
    const sentEffort = options?.reasoningEffort ?? run.liveChat?.reasoningEffort ?? getChatMetadata(run.chatId)?.reasoningEffort ?? null
    const modelProfile = client.provider.models?.find(m => m.id === client.provider.model)
    const effortSupported = sentEffort !== null && sentEffort !== undefined
      ? (modelProfile ? supportsReasoningEffort(sentEffort, modelProfile.reasoningOptions) : null)
      : null
    emit(run, {
      type: "request-usage",
      providerId: client.provider.id,
      model: client.provider.model,
      input: Number(completion.usage.inputTokens ?? 0) || 0,
      cacheRead: Number(completion.usage.cacheReadInputTokens ?? 0) || 0,
      cacheWrite: Number(completion.usage.cacheCreationInputTokens ?? 0) || 0,
      kind,
      ...(sentEffort !== null && sentEffort !== undefined ? { reasoningEffort: sentEffort, effortSupported } : {}),
    })
    if (kind !== "auxiliary" && process.env.MCP_HUB_TRACE_MODEL_CALLS === "1") emit(run, modelCallEvent(kind, completion, options))
  }
}

/** ARCH7 реплей: точный ответ модели на основной запрос (см. AgentEvent "model-call"). */
function modelCallEvent(kind: "first" | "tool-round" | "auto-continuation", completion: WorkerCompletion, options?: CompleteOptions): AgentEvent {
  const messages = options?.messages ?? []
  const requestHash = crypto.createHash("sha256").update(JSON.stringify({ messages, tools: (options?.tools ?? []).map(t => t.name) })).digest("hex").slice(0, 16)
  return {
    type: "model-call",
    kind,
    text: completion.text ?? "",
    toolCalls: (completion.toolCalls ?? []).map(c => ({ id: c.id, name: c.name, arguments: c.arguments ?? {} })),
    requestHash,
    messages: messages.length,
  }
}

function meterFail(run: ActiveRun, error: unknown, auxiliary: boolean): void {
  if (run.finished) return
  // ТЗ V39-09: отказ допуска первой попытки — тело не ушло в сеть.
  if (error instanceof LocalQuotaWaitError || (isRequestAdmissionError(error) && error.sentAttempts === 0)) run.usageMeter.notSent(auxiliary)
  else run.usageMeter.fail(auxiliary)
}

/**
 * ARCH5 §3.3.2 п.1: ЕДИНЫЙ допуск сетевой попытки — для главного агента И
 * дочернего воркера (delegate/worker.ts). Структурный допуск PreparedRequest
 * (пары, модель, cap, схемы, изображения, байты) + резерв журнала расходов
 * (UsageLedger) на КАЖДУЮ попытку, включая повторы адаптера; сверка с фактом.
 * structural: "always" — свой снимок всегда (воркер); "if-missing" — только
 * если вызывающий не передал собственный admitAttempt (агент: основной
 * запрос хода уже несёт PreparedRequest с ревизией review).
 */
export async function completeWithAdmission(
  client: WorkerLLMClient,
  options: CompleteOptions,
  admission: { ledger?: UsageLedger; channel: LedgerChannel; structural: "always" | "if-missing" },
): Promise<WorkerCompletion> {
  if (admission.structural === "always" || !options.admitAttempt) {
    const frozen = freezePreparedRequest({ messages: options.messages, tools: options.tools ?? [], model: client.provider.model, maxOutputTokens: options.maxOutputTokens ?? null })
    const state: AttemptAdmissionState = {}
    const chained = admission.structural === "always" ? options.admitAttempt : undefined
    options = { ...options, admitAttempt: (body, info) => { chained?.(body, info); admitNetworkAttempt(frozen, body, info, state) } }
  }
  const ticket = admission.ledger?.ticket(admission.channel, `${client.provider.id}/${client.provider.model}`, client.provider, options.maxOutputTokens ?? client.provider.capabilities?.maxOutputTokens ?? 0)
  if (ticket) {
    const structural = options.admitAttempt
    options = { ...options, admitAttempt: (body, info) => { structural?.(body, info); ticket.admit(body, info) } }
  }
  try {
    const completion = await client.complete(options)
    if (ticket) {
      // Клиент не вызвал допуск (двойник/старый адаптер) — резерв задним числом, затем факт.
      if (ticket.reservedAttempts === 0) ticket.recordWithoutAdmission({ messages: options.messages, tools: options.tools })
      ticket.settle({ inputTokens: completion.usage.inputTokens, reported: completion.usageReported?.input !== false && completion.usage.inputTokens > 0, cost: costOf(completion, client) })
    }
    return completion
  } catch (error) {
    ticket?.fail(isRequestAdmissionError(error) ? error.sentAttempts : undefined)
    throw error
  }
}

/** Серверное сжатие с резервом журнала расходов (агент: auxiliary, воркер: child). */
export function withLedgerCompaction(client: WorkerLLMClient, ledger: UsageLedger | undefined, channel: LedgerChannel, transform?: (options: Parameters<NonNullable<WorkerLLMClient["compact"]>>[0]) => Parameters<NonNullable<WorkerLLMClient["compact"]>>[0]): NonNullable<WorkerLLMClient["compact"]> | undefined {
  const compact = client.compact
  if (!compact) return undefined
  return async options => {
    const ticket = ledger?.ticket(channel, `${client.provider.id}/${client.provider.model}`, client.provider, options.maxOutputTokens ?? 0)
    const structural = options.admitAttempt
    if (ticket) options = { ...options, admitAttempt: (body, info) => { structural?.(body, info); ticket.admit(body, info) } }
    try {
      const completion = await compact.call(client, transform ? transform(options) : options)
      ticket?.settle({ inputTokens: completion.usage.inputTokens, reported: completion.usage.inputTokens > 0, cost: costOf(completion, client) })
      return completion
    } catch (error) {
      ticket?.fail(isRequestAdmissionError(error) ? error.sentAttempts : undefined)
      throw error
    }
  }
}

/** ТЗ V39-06/09: основной/служебный запрос агента — общий допуск + метрики хода. */
/**
 * S21 Д87 (живая очередь dahl 2026-12-04): «провайдер занят» — 429
 * model_concurrency или 502/503 «at capacity» — чужая временная занятость
 * слота модели, а не провал запроса. Бесплатный dahl пропускает ~1 из 4
 * запросов (замер 2026-12-04, Retry-After=10 с), и середина хода падала
 * ошибкой, а прогон стенда уходил в infra. Повторяем ТОТ ЖЕ запрос по
 * Retry-After в пределах MCP_HUB_BUSY_RETRY_MS (по умолчанию 0 — прежнее
 * поведение; стенд A/B выставляет явно). Неудачные попытки не несут токенов.
 */
const PROVIDER_BUSY_RE = /model_concurrency|concurrency capacity|at concurrency|at capacity/i
function providerBusyWaitMs(error: unknown): number | null {
  const e = error as { status?: unknown; retryAfterMs?: unknown; message?: unknown } | null
  const status = typeof e?.status === "number" ? e.status : null
  const text = error instanceof Error ? error.message : String(error)
  if (!(status === 429 || status === 502 || status === 503 || /\b(?:429|502|503)\b/.test(text))) return null
  if (!PROVIDER_BUSY_RE.test(text)) return null
  const ra = typeof e?.retryAfterMs === "number" && Number.isFinite(e.retryAfterMs) ? e.retryAfterMs : 10_000
  // джиттер 0–3 с: параллельные ходы не стучатся в освободившийся слот разом
  return Math.min(Math.max(ra, 5_000), 60_000) + Math.floor(Math.random() * 3_000)
}

export async function meteredCompletion(port: TransportPort, run: ActiveRun, client: WorkerLLMClient, options: CompleteOptions, auxiliary = false): Promise<WorkerCompletion> {
  const budgetMs = Number(process.env.MCP_HUB_BUSY_RETRY_MS ?? 0)
  const deadline = Date.now() + (Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : 0)
  for (;;) {
    try {
      return await meteredCompletionOnce(port, run, client, options, auxiliary)
    } catch (error) {
      const waitMs = providerBusyWaitMs(error)
      if (waitMs == null || run.finished || options.signal?.aborted || Date.now() + waitMs > deadline) throw error
      port.logger.warn(`[transport] event=provider-busy-retry wait=${waitMs}ms model=${client.provider.id}/${client.provider.model}`)
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
      if (run.finished || options.signal?.aborted) throw error
    }
  }
}

async function meteredCompletionOnce(port: TransportPort, run: ActiveRun, client: WorkerLLMClient, options: CompleteOptions, auxiliary: boolean): Promise<WorkerCompletion> {
  run.usageMeter.begin(auxiliary)
  try {
    const completion = await completeWithAdmission(client, options, { ledger: run.ledger, channel: auxiliary ? "auxiliary" : "main", structural: "if-missing" })
    await recordProviderContextEffects(run.chatId, completion, completion.usage.contextInputTokens ?? completion.usage.inputTokens).catch(error => port.logger.warn(`[context] event=journal-unavailable error=${String(error)}`))
    meterComplete(run, completion, client, auxiliary, (r, event) => port.emit(r, event), options)
    return completion
  } catch (error) {
    meterFail(run, error, auxiliary)
    throw error
  }
}

/** Серверное сжатие — служебный запрос того же журнала цели (ТЗ V39-06). */
export function compactionClient(run: ActiveRun, client: WorkerLLMClient): WorkerLLMClient {
  const compact = withLedgerCompaction(client, run.ledger, "auxiliary", options => ({
    ...options,
    cacheKey: run.chatId,
    reasoningEffort: run.liveChat?.reasoningEffort ?? getChatMetadata(run.chatId)?.reasoningEffort ?? options.reasoningEffort,
  }))
  if (!compact) return client
  return {
    ...client,
    compact: async options => {
      run.usageMeter.begin(true)
      try {
        const completion = await compact(options)
        // S21, Д3: сжатие — auxiliary-запрос; событие идёт в буфер run.events
        // (port здесь нет), стенд увидит kind="auxiliary" и не смешает его
        // с раундами хода. Объект соответствует варианту AgentEvent без каста.
        const auxUsageEvent: AgentEvent = { type: "request-usage", providerId: client.provider.id, model: client.provider.model, input: Number(completion.usage.inputTokens ?? 0) || 0, cacheRead: Number(completion.usage.cacheReadInputTokens ?? 0) || 0, cacheWrite: Number(completion.usage.cacheCreationInputTokens ?? 0) || 0, kind: "auxiliary" }
        run.events.push(auxUsageEvent)
        meterComplete(run, completion, client, true)
        return completion
      } catch (error) {
        meterFail(run, error, true)
        throw error
      }
    },
  }
}

export type ReviewedRequest = { messages: ChatMessage[]; tools: ToolDef[]; maxOutputTokens: number }

/** REVIEW_GATE: пауза до проверки состава запроса пользователем. */
export async function reviewRequest(port: TransportPort, run: ActiveRun, lease: EndpointLease, messages: ChatMessage[], tools: ToolDef[], effort?: string | number, outputLimit?: number, signal?: AbortSignal): Promise<ReviewedRequest | null> {
  const id = crypto.randomUUID()
  const blocks = requestBlocks(messages, tools, -1)
  for (const b of blocks) if (b.kind === "image") { b.dimensions = imageDimsFromBase64(b.content) ?? undefined; b.imageTokens = visionTokensFor(b.dimensions ?? null) }
  const started = Date.now()
  try {
    return await raceAbort(new Promise<ReviewedRequest | null>(resolve => {
      const maxOutputTokens = Math.min(outputLimit ?? run.prepared?.maxOutputTokens ?? lease.maxOutputTokens, lease.maxOutputTokens)
      run.waitingReview = {
        view: { id, blocks, model: `${lease.providerId}/${lease.model}`, contextTokens: lease.contextTokens, maxOutputTokens, sourceRevision: run.prepared?.revision },
        messages, tools, client: lease.client, reasoningEffort: effort, resolve,
      }
      port.emit(run, { type: "llm-wait", deadlineAt: null })
      port.emit(run, { type: "note", text: "Запрос подготовлен. Ожидаю проверки состава перед обращением к модели." })
    }), AbortSignal.any([run.abort.signal, signal ?? run.abort.signal]))
  } finally {
    run.waitingReview = undefined
    run.reviewPausedMs = (run.reviewPausedMs ?? 0) + Date.now() - started
  }
}

/** Служебный запрос (сводка/надзиратель/vision) — тот же допуск, что у основного. */
export async function reviewedAuxiliaryCompletion(port: TransportPort, run: ActiveRun, lease: EndpointLease, options: CompleteOptions): Promise<WorkerCompletion> {
  let opts = options
  if (run.prepared?.reviewEachStep) {
    const reviewed = await reviewRequest(port, run, lease, options.messages, options.tools ?? [], options.reasoningEffort, options.maxOutputTokens, options.signal)
    if (!reviewed || run.abort.signal.aborted || run.finished) throw new Error("Ход остановлен во время проверки запроса")
    opts = { ...options, messages: reviewed.messages, tools: reviewed.tools.length ? reviewed.tools : undefined, maxOutputTokens: reviewed.maxOutputTokens }
    // ТЗ V39-09: проверенный служебный запрос — допуск каждой попытки (схемы/изображения/лимит/пары).
    const frozen = freezePreparedRequest({ messages: reviewed.messages, tools: reviewed.tools, model: lease.client.provider.model, maxOutputTokens: reviewed.maxOutputTokens, revision: run.reviewRevision ?? null, reviewed: true })
    const admission: AttemptAdmissionState = {}
    const chained = opts.admitAttempt
    opts = { ...opts, admitAttempt: (body, info) => { chained?.(body, info); admitNetworkAttempt(frozen, body, info, admission) } }
  }
  return raceAbort(meteredCompletion(port, run, lease.client, opts, true), AbortSignal.any([run.abort.signal, options.signal ?? run.abort.signal]))
}

/** Итерация после PREPARE_CONTEXT (ContextEngine) — то, что уходит в ADMIT/CALL. */
export type PreparedIteration = PrepareIterationResult & {
  budget: ContextBudget
  budgetKey: string
  t0: number
  tokensBeforeEconomy: number
  requestOutputTokens: number
}

/** Учёт ответа основного запроса: калибровка бюджета, журналы контекста и
 *  экономии, часы кэша, успех аренды, фаза «process» в UI. */
export async function recordCompletionUsage(
  port: { emit: (event: AgentEvent) => void; logger: { info: (message: string) => void; warn: (message: string) => void } },
  ctx: { run: ActiveRun; tools: ToolDef[]; lease: EndpointLease; economyMetrics: boolean },
  prepared: PreparedIteration,
  completion: WorkerCompletion,
  requestStartedAt: number,
  effort: CompleteOptions["reasoningEffort"],
): Promise<void> {
  const { run, lease } = ctx
  const { budget, budgetKey, stateTokens, stages, countInput } = prepared
  const outgoing = prepared.outgoing
  const logWarn = (error: unknown) => port.logger.warn(`[context] event=journal-unavailable error=${String(error)}`)
  const previousOutgoing = run.lastOutgoing
  run.lastOutgoing = outgoing
  run.lastReasoningEffort = effort
  const previousOutputNeed = budget.outputNeed
  const usage = { ...completion.usage, inputTokens: Math.max(0, completion.usage.inputTokens - stateTokens), ...(completion.usage.contextInputTokens !== undefined ? { contextInputTokens: Math.max(0, completion.usage.contextInputTokens - stateTokens) } : {}) }
  budget.observe(outgoing, ctx.tools, { ...completion, usage })
  if (budget.outputNeed > previousOutputNeed) port.logger.info(`[context] event=output-floor-raised before=${previousOutputNeed} after=${budget.outputNeed} reason=${completion.finishReason}`)
  const rates = lease.client.provider.pricing ? resolvedPricing(lease.client.provider) : undefined
  const savedTokens = Math.max(0, budget.estimate(restoreEconomyMessages(outgoing.map(message => message.economyOriginals ? { ...message, economyPinned: false } : message)), ctx.tools) - budget.estimate(outgoing, ctx.tools))
  const tailGrowth = previousOutgoing ? Math.max(0, budget.estimate(outgoing, ctx.tools) - budget.estimate(previousOutgoing, ctx.tools)) : undefined
  const prefixRewriteTokens = tailGrowth === undefined ? undefined : Math.max(0, (completion.usage.cacheCreationInputTokens ?? 0) - tailGrowth)
  if (savedTokens || stages.length || prefixRewriteTokens) {
    await recordContextUsage(run.chatId, {
      prefixRewriteTokens, savedTokens, cacheWriteTokens: completion.usage.cacheCreationInputTokens ?? 0,
      cacheReadPrice: rates ? rates.cacheReadPer1M ?? rates.inputPer1M * (rates.cacheReadMultiplier ?? 1) : undefined,
      cacheWritePrice: rates ? rates.cacheWritePer1M ?? rates.inputPer1M * (rates.cacheWriteMultiplier ?? 1) : undefined,
      cacheWriteCost: rates ? inputCost({ ...normalizeUsage(completion.usage), uncachedInputTokens: 0, cacheReadInputTokens: 0 }, rates) : null,
    }).catch(logWarn)
  }
  lastContextRequests.set(run.chatId, requestStartedAt)
  lastContextRequests.set(run.chatId + ":" + budgetKey, requestStartedAt)
  // ARCH7 §3.3 (7.6, X8): срок кэша префикса — от начала этого запроса.
  cacheDeadlines.set(run.chatId, requestStartedAt + effectiveCacheTtlSeconds(lease.client.provider, run.chatId) * 1000)
  if (cacheDeadlines.size > 1000) cacheDeadlines.delete(cacheDeadlines.keys().next().value!)
  if (completion.compactionEmpty) {
    port.logger.warn(`[context] event=compaction-empty ${JSON.stringify({ chatId: run.chatId, model: budgetKey, stopReason: completion.finishReason })}`)
    await recordContextEvent(run.chatId, { reason: "compaction-empty", engine: "Anthropic", before: countInput(outgoing), after: countInput(outgoing), cost: 0, stages: ["compaction-empty"] }).catch(logWarn)
  }
  if (lastContextRequests.size > 1000) lastContextRequests.delete(lastContextRequests.keys().next().value!)
  port.logger.info(`[context] event=usage ${JSON.stringify({ model: budgetKey, inputTokens: completion.usage.inputTokens, contextInputTokens: completion.usage.contextInputTokens, cacheReadInputTokens: completion.usage.cacheReadInputTokens, stages })}`)
  if (ctx.economyMetrics) {
    try {
      const saved = readEconomyMetrics(run.chatId)
      // ARCH7 7.1 (методика economy-telemetry удалена именно потому, что
      // «телеметрия экономии пишется всегда»): когда физическая ступень сама
      // укладывает историю в цель R, ход не доходит до ступени сводки —
      // единственного создателя записи метрик (economy-apply.ts), и телеметрия
      // такого чата терялась целиком. Создаём запись здесь, с фактической
      // экономией этого хода (c21 · B7/P2); дальнейшие ходы дописываются как
      // прежде поверх существующей записи.
      const metrics: EconomyMetrics = saved ?? {
        before: prepared.tokensBeforeEconomy,
        afterRules: messagesTokens(outgoing),
        afterSummary: messagesTokens(outgoing),
        requests: 0, inputTokens: 0, outputTokens: 0, estimatedFailedInputTokens: 0, failures: 0, cacheHits: 0, preparationMs: 0,
        status: "Ход без LLM-сводки (физическая ступень уложилась в цель)",
        updatedAt: 0,
      }
      saveEconomyMetrics(run.chatId, { ...metrics, updatedAt: Date.now(), workerInputTokens: (metrics.workerInputTokens ?? 0) + completion.usage.inputTokens, workerOutputTokens: (metrics.workerOutputTokens ?? 0) + completion.usage.outputTokens, estimatedSavedInputTokens: (metrics.estimatedSavedInputTokens ?? 0) + Math.max(0, prepared.tokensBeforeEconomy - messagesTokens(outgoing)) })
    } catch (error) { port.logger.warn(String(error)) }
  }
  port.emit({ type: "assistant-preview", text: "" })
  lease.success({ latencyMs: Date.now() - prepared.t0, genMs: completion.timing.genMs, ttftMs: completion.timing.ttftMs, outputTokens: completion.usage.outputTokens })
  // Фаза обработки результатов со сторожевым сроком (обратный отсчёт в UI).
  port.emit({ type: "llm-wait", deadlineAt: Date.now() + lease.requestTimeoutMs, phase: "process" })
}


