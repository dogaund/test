import path from "node:path"
import type { ChatMessage, ToolCall, WorkerCompletion } from "../../protocol"
import { ProviderError } from "../../delegate/llm-client"
import type { ActiveRun } from "../session-types"
import type { AgentProject } from "../types"
import type { TurnConfig } from "./turn-config"
import { initTurn, type TurnEnginePort, type TurnScope } from "./turn-init"
import { evaluateTextReply, type StepVerdict } from "./turn-completion"
import { runStepLoop, done, CONTINUE, RETRY, type StepOutcome, type StepReply } from "./step-kernel"
import { recoverFromRequestError } from "./turn-recovery"
import { withProjectExperiments } from "./policy/settings-snapshot"
import { methodActivationEvent } from "./method-activations"
import { leaseSummaryGenerate } from "../context-methods"
import { executeToolBatch, prefetchParallelReads, type ToolBatchContext } from "./tool-executor"
import { prepareIterationContext, arrivalCapForInsertion } from "./context-engine"
import { readFilesRegistry, liveStaleEconomics } from "./context-helpers"
import { freezePreparedRequest, admitNetworkAttempt, type AttemptAdmissionState } from "./prepared-request"
import { estimateBodyInputTokens } from "./usage-ledger"
import { recordCompletionUsage, type PreparedIteration } from "./turn-transport"
import { takeoverStateNote } from "./supervisor-controller"
import { isRequestAdmissionError } from "../../delegate/request-admission"
import { refreshContextModel } from "../../delegate/capabilities/context-model"
import { effectiveCacheTtlSeconds } from "../../delegate/capabilities/cache-policy"
import { completionCost } from "../../delegate/pricing"
import { budgetForProvider } from "../context-budget"
import { needsExactCount, TASK_TOOL_PREFIX, NOTES_TOOL_PREFIX, toArrivalKind } from "../context-policy"
import { resultKind } from "../context-result"
import { currentContextState } from "../context-state"
import { collectAttachmentLabels } from "../server-compaction"
import { archiveContextAsync } from "../context-archive"
import { readNotes } from "../notes"
import { codeIndexFor } from "../../code-index/service"
import { skeletonProvider } from "./skeleton-provider"
import { turnReasoningEffort } from "./phase-effort"
import { hydrateScoutTargets } from "../file-observations"
import { requestBlocks } from "../request-preview"
import { measureRequestBlocks, requestCompositionFromBlocks } from "../request-metrics"
import { recordRequest } from "../request-journal"
import { imageDimsFromBase64, visionTokensFor } from "../image-dims"
import { estimateTextTokens } from "../token-estimate"
import { economyHash } from "../token-economy-store"
import { messagesTokens, restoreEconomyMessages, sourceId } from "../token-economy"
import { beginLoopGuardRequest, longTurnHintNeeded } from "../loop-guard"
import { budgetStopText, checkTurnLimits, median, resolveTurnInputBudget } from "../turn-budget"
import { isReadOnlyTool, isReadOnlyCall, routerDirectBudget, needsToolConfirm, argsForToolCall } from "../classify"
import { lastDelegateRecordFailed } from "../delegation-context"
import { effectiveCalls, toolParts } from "../../effective-calls"
import { finishToolAction, unresolvedToolActions } from "../tool-action-journal"
import { lastContextRequests, retainedAfterCompaction } from "../context-request-clock"
import { runSessionStartCompactHooks } from "../../pipeline/hooks"
import { repoMapForState } from "./repo-map-state"
import { ASK_USER_TOOL, MAX_CONSEC_TOOL_FAILS, raceAbort, recoveryContext, splitThinking } from "../session-utils"

/**
 * ARCH5 §3.3.2: TurnStepEngine — ЕДИНЫЙ исполняемый конвейер хода.
 *
 *   INIT → [лимиты] → PREPARE_CONTEXT (ContextEngine + policy.context)
 *        → ADMIT_REQUEST (PreparedRequest + UsageLedger) → CALL_LLM
 *        → EVALUATE_REPLY (CompletionPolicy) | PLAN/EXECUTE_TOOLS
 *        → INGEST_RESULTS (ToolExecutor/Ingestor) → … → COMMIT_TURN
 *
 * Порядок фаз и счётчик итераций — ОБЩИЙ step-kernel (core/step-kernel.ts),
 * на нём же работает дочерний воркер (delegate/worker.ts).
 * Конфиг хода заморожен (TurnConfig); ни readSettings(), ни
 * experimentEnabled() здесь не вызываются (гард R8). Режимы — профили:
 * Q/E, single/persist, normal/plan — только поля config.policy (ARCH6 §4.2)
 * и живой тумблер TurnInputEvent (run.liveContinuation).
 */

type RequestVerdict =
  | { kind: "ok"; text: string; toolCalls: ToolCall[]; diagnostics: WorkerCompletion["responseDiagnostics"] }
  | { kind: "stop" | "retry" | "continue" }

const LOOP_GUARD_STOP_TEXT = "Ход остановлен защитой от зацикливания (loop-guard): те же вызовы инструментов повторяются без продвижения даже после подсказки сменить подход. Состояние задач сохранено; смените подход и продолжите новым сообщением."
const LONG_TURN_NOTE = "[служебное уведомление хаба, не запрос пользователя] Ход идёт дольше обычного для этого класса задач. Проверь, что продвижение есть; если повторяешь одно и то же — смени подход или заверши ход с промежуточным итогом"

/** ТЗ-АРХ-2 (A-01): ревью состава применяется через TurnTranscript.replaceAll. */
function retainReviewedSelection(transcript: TurnScope["transcript"], outgoing: ChatMessage[], reviewed: ChatMessage[]): ChatMessage[] {
  const kept = new Map(reviewed.map(m => [m.economySource ?? sourceId(m), m]))
  const removed = new Set<string>(), edits = new Map<string, ChatMessage>()
  for (const before of outgoing) {
    const id = before.economySource ?? sourceId(before)
    const after = kept.get(id) ?? reviewed.find(m => m.role === before.role && m.toolCallId && m.toolCallId === before.toolCallId)
    if (!after) {
      for (const original of restoreEconomyMessages([before])) removed.add(sourceId(original))
    } else if (after.content !== before.content || JSON.stringify(after.images) !== JSON.stringify(before.images)) {
      const originals = restoreEconomyMessages([before])
      originals.forEach(m => removed.add(sourceId(m)))
      edits.set(sourceId(originals[0]), { ...after, economyPinned: true, economyManual: true, economyOriginals: undefined })
    }
  }
  const next = transcript.messages.flatMap(m => edits.has(sourceId(m)) ? [edits.get(sourceId(m))!] : removed.has(sourceId(m)) ? [] : [m])
  transcript.replaceAll(...next)
  return next
}

export class TurnStepEngine {
  private s!: TurnScope
  /** ARCH7 §2.6 (7.6): вывод хука SessionStart:compact — в <state> до конца хода. */
  private compactionContext: string | undefined
  /** ARCH7 §4.3 (7.6, X3): карта репозитория первого запроса задачи. */
  private repoMap: string | undefined

  constructor(
    private readonly port: TurnEnginePort,
    private readonly run: ActiveRun,
    private readonly project: AgentProject,
    private readonly buildConfig: (chat: NonNullable<ActiveRun["liveChat"]>) => TurnConfig,
  ) {}

  private get model(): string {
    return `${this.s.turn.lease.providerId}/${this.s.turn.lease.model}`
  }

  /** Весь ход: INIT → общий step-kernel (итерации) → COMMIT_TURN. */
  async execute(): Promise<void> {
    const scope = await initTurn(this.port, this.run, this.project, this.buildConfig)
    if (!scope) return
    this.s = scope
    const maxIterations = scope.config.runtime.maxIterations
    // Ход финализирует порт (COMMIT_TURN) — результат роли агента пустой.
    const stop = done<void>(undefined)
    const fromVerdict = (verdict: StepVerdict): StepOutcome<void> => (verdict === "stop" ? stop : CONTINUE)
    await runStepLoop<void, StepReply & { diagnostics: WorkerCompletion["responseDiagnostics"] }>(maxIterations, {
      // Правка 4 ревью: граница запроса — подсказки loop-guard прошлого запроса показаны.
      beginRequest: () => beginLoopGuardRequest(scope.loopGuard),
      guard: iter => {
        if (this.run.abort.signal.aborted) { this.finishWith("aborted", scope.finalText, { stopped: true }); return stop }
        return this.turnLimitsReached(iter) ? stop : null
      },
      request: async iter => {
        const reply = await this.requestModel(iter)
        if (reply.kind === "ok") return { kind: "reply", reply }
        return reply.kind === "stop" ? stop : reply.kind === "retry" ? RETRY : CONTINUE
      },
      evaluateText: async reply => fromVerdict(await evaluateTextReply(this.port, scope, reply.text, reply.diagnostics)),
      executeTools: async (reply, iter) => {
        scope.counters.emptyStreak = 0
        return fromVerdict(await this.executeTools(iter, reply.text, reply.toolCalls))
      },
      exhausted: () => {
        // Лимит итераций: честно сообщаем, а не молча обрезаем.
        this.port.emit(this.run, { type: "note", text: `достигнут предел итераций (${maxIterations}) — ход завершён принудительно` })
        this.finishWith("iteration-limit", scope.finalText || "Достигнут предел итераций хода. Продолжите следующим сообщением.")
      },
    })
  }

  private finishWith(endReason: Parameters<TurnEnginePort["finish"]>[1]["endReason"], text = this.s.finalText, extra: { stopped?: boolean; error?: unknown; model?: string } = {}): void {
    this.port.finish(this.run, { text, thinking: this.s.thinking, records: this.s.records, planTurn: this.s.config.policy.completion.planTurn, model: this.model, endReason, ...extra })
  }

  /** ТЗ-АРХ-2 (§3.4): таймаут хода (без времени инструментов), бюджет и марафон. */
  private turnLimitsReached(iter: number): boolean {
    const { run, s } = this
    const toolTimeMs = s.records.reduce((sum, record) => sum + (record.durationMs || 0), 0)
    if (Date.now() - run.startedAt - (run.reviewPausedMs ?? 0) - toolTimeMs > s.config.runtime.turnTimeoutMs) {
      this.finishWith("timeout", s.finalText || "Сохранён прогресс; продолжение в следующем ходе.", { model: undefined })
      return true
    }
    const snap = run.usageMeter.snapshot()
    const budget = this.softBudget()
    const limits = checkTurnLimits({
      used: snap, budget, marathonAt: s.config.runtime.marathonAt, iteration: iter + 1,
      marathonHinted: s.notes.marathonHinted, budgetWarned: s.notes.budgetWarned, canDelegate: s.canDelegate,
    })
    if (limits.stop) {
      const weightedUsed = snap.weightedWorkingInputIncomplete ? null : snap.weightedWorkingInputTokens
      this.port.emit(run, { type: "note", text: `бюджет входных токенов хода исчерпан (${limits.stop.usage} из ${limits.stop.budget}${weightedUsed !== null ? " платных, с учётом кэша" : ""}) — ход остановлен` })
      this.finishWith("budget", s.finalText || limits.stop.text)
      return true
    }
    if (limits.budgetNote) { s.notes.budgetWarned = true; s.notes.budget = limits.budgetNote }
    if (limits.marathonNote) {
      s.notes.marathonHinted = true
      s.notes.marathon = limits.marathonNote
      this.port.emit(run, { type: "note", text: `ход длится ${iter + 1} итераций — марафонское напоминание о достаточности добавлено в <state> текущего запроса` })
    }
    return false
  }

  /** Мягкий бюджет хода: профиль контекста решает формулу (Q — фикс, E — медиана). */
  private softBudget(): number {
    return resolveTurnInputBudget({
      configured: this.s.config.limits.inputTokens,
      adaptive: this.s.config.policy.context.turnBudget === "median",
      requestInputs: this.run.usageMeter.getRequestInputs(),
    })
  }

  /** PREPARE_CONTEXT → ADMIT_REQUEST → CALL_LLM (ошибки → TURN_RECOVERY). */
  private async requestModel(iter: number): Promise<RequestVerdict> {
    const { run, s, port } = this
    const preview = { text: "", lastAt: 0, attempts: 0 }
    try {
      // Keep the exact tool prefix chosen at turn start, even during MCP reconnects.
      s.messages.forEach(m => { m.economySource ??= sourceId(m) })
      run.economyRawMessages = s.messages
      await refreshContextModel(s.turn.lease.client.provider, run.abort.signal)
      const prepared = await this.prepareContext(iter)
      if (!prepared) return { kind: "stop" }
      const admitted = this.admitRequest(prepared)
      if (!admitted) return { kind: "stop" }
      const completion = await this.callModel(iter, prepared, admitted, preview)
      return this.acceptCompletion(completion)
    } catch (err) {
      // ТЗ V39-09: отказ допуска — тело НЕ отправлено: ротация бессмысленна.
      if (isRequestAdmissionError(err) && !run.abort.signal.aborted) {
        port.emit(run, { type: "note", text: `${err.message}${err.sentAttempts ? ` (до отказа отправлено попыток: ${err.sentAttempts})` : " (в сеть ничего не ушло)"}` })
        if (err.code === "budget") this.finishWith("budget", s.finalText || err.message)
        else this.finishWith("fatal-error", s.finalText, { error: err })
        return { kind: "stop" }
      }
      // TURN_RECOVERY: ротация/429/переполнение окна — core/turn-recovery.ts.
      const action = await recoverFromRequestError({
        error: err,
        run, chat: s.chat, project: this.project, transcript: s.transcript, messages: s.messages, tools: s.tools,
        turn: s.turn,
        counters: { switches: s.counters.switches, rateWaits: s.counters.rateWaits },
        modelRetryAt: s.modelRetryAt, providerRetryAt: s.providerRetryAt, quotaRejectedPairs: s.quotaRejectedPairs,
        emergency: s.emergency, contextBudgets: s.contextBudgets,
        currentUserMessage: s.currentUserMessage, forcedModel: s.forcedModel, requireVision: s.requireVision, estimateTokens: s.estimateTokens,
        emit: event => port.emit(run, event),
        acquire: (pool, tokens, forced, opts) => port.deps.acquire(pool, tokens, forced, opts),
        explainAcquire: (pool, tokens, forced, opts) => port.deps.explainAcquire?.(pool, tokens, forced, opts),
        markToolsUnsupported: (providerId, model) => port.deps.markToolsUnsupported?.(providerId, model),
        logger: port.deps.host.logger,
        preview: () => preview.text,
      })
      s.counters.switches = action.switches
      s.counters.rateWaits = action.rateWaits
      if (action.kind === "finish-aborted") { this.finishWith("aborted", s.finalText, { stopped: true }); return { kind: "stop" } }
      if (action.kind === "retry-iteration") return { kind: "retry" }
      if (action.kind === "next-iteration") return { kind: "continue" }
      throw action.error
    }
  }

  /** PREPARE_CONTEXT: ЕДИНЫЙ пайплайн ContextEngine с профилем хода. */
  private async prepareContext(iter: number): Promise<PreparedIteration | null> {
    const { run, s, port } = this
    const cfg = s.config
    const lease = s.turn.lease
    const budgetKey = `${lease.providerId}/${lease.model}`
    let contextBudget = s.contextBudgets.get(budgetKey)
    if (!contextBudget) {
      contextBudget = budgetForProvider(lease.client.provider, lease.contextTokens, run.prepared?.maxOutputTokens ?? lease.maxOutputTokens)
      s.contextBudgets.set(budgetKey, contextBudget)
    }
    const budget = contextBudget
    const isAnthropicApi = () => !!lease.client.provider.baseUrl && new URL(lease.client.provider.baseUrl).hostname === "api.anthropic.com"
    if (lease.client.countTokens && isAnthropicApi() && !budget.hasToolTokens(s.tools) && Date.now() > s.counters.countTokensCooldown) {
      try { budget.recordToolTokens(s.tools, await lease.client.countTokens({ messages: [], tools: s.tools, signal: run.abort.signal })) } catch (error) { s.counters.countTokensCooldown = Date.now() + 60000; port.deps.host.logger.warn(`[context] event=tools-count-unavailable error=${String(error)}`) }
    }
    const settings = cfg.runtime.economyProfile
    // c14 (дефект 3): coldCache — на КАЖДОЙ итерации и по ключу пары провайдер×модель.
    const modelReqAt = lastContextRequests.get(run.chatId + ":" + budgetKey)
    const cacheSwitchedCold = modelReqAt === undefined && lastContextRequests.has(run.chatId)
    const lastRequestAt = cacheSwitchedCold ? 1 : modelReqAt ?? (iter === 0 ? lastContextRequests.get(run.chatId) : undefined)
    const cacheTtlSeconds = effectiveCacheTtlSeconds(lease.client.provider, run.chatId)
    const isColdByTtl = lastRequestAt !== undefined && (Date.now() - lastRequestAt) > cacheTtlSeconds * 1000
    const tokensBeforeEconomy = messagesTokens(s.messages)
    lease.noteStart()
    const t0 = Date.now()
    port.emit(run, { type: "llm-wait", deadlineAt: t0 + lease.requestTimeoutMs })
    const routerDirect = this.project.settings.poolMode === "router" && s.canDelegate ? routerDirectBudget(s.records) : { tokens: 0, calls: 0 }
    const delegateHint = routerDirect.tokens >= s.routerDirectTokens || routerDirect.calls >= s.routerDirectCalls
    const userId = s.currentUserMessage ? sourceId(s.currentUserMessage) : undefined
    // ТЗ-АРХ-2 (§3.1): сборка <state> над ТЕКУЩИМ видом исходящих и stale-картой.
    // ARCH7 §4.3 (7.6, X3): карта репозитория — один раз, в первом запросе задачи пользователя.
    if (iter === 0 && cfg.runtime.experiments.repoMapState && (run.turnKind ?? "user") === "user") {
      this.repoMap = (await repoMapForState(this.project.dir, cfg.runtime.codeIndex, s.currentUserMessage?.content ?? "")) ?? undefined
      // Манипуляционная проверка X3: карта действительно попала в <state> первого запроса.
      if (this.repoMap) port.emit(run, methodActivationEvent("repo-map-state", `${this.repoMap.length} симв.`))
    } else if (iter > 0) this.repoMap = undefined
    const buildState = (compactionOccurred: boolean, view: { outgoing: ChatMessage[]; stale: ReadonlyMap<string, string>; compactionContext?: string }): string => {
      if (view.compactionContext) this.compactionContext = view.compactionContext
      const staleFiles = new Set(view.stale.values())
      return currentContextState(s.chat, s.records, this.project.dir, userId, {
        economyGoal: view.outgoing.findLast(message => message.economyGoal)?.economyGoal,
        goalInTail: !!userId && view.outgoing.some(message => sourceId(message) === userId),
        compaction: s.compactionState,
        attachments: collectAttachmentLabels(view.outgoing.filter(message => message.economySummary)),
        notes: readNotes(s.chat.id),
        limit: budget.snapshot(budget.estimate(view.outgoing, s.tools)).inputLimit,
        stale: [...view.stale].map(([id, file]) => `${path.relative(this.project.dir, file)} (чтение в [msg:${id}])`),
        delegateHint,
        delegateFirewall: cfg.runtime.routerReadFirewall,
        budgetNote: s.notes.budget,
        marathonNote: s.notes.marathon,
        longTurnNote: s.notes.longTurn,
        takeoverNote: s.supervisor.takenOver ? takeoverStateNote() : undefined,
        ...(compactionOccurred ? { readFilesAfterCompaction: readFilesRegistry(s.records, staleFiles, this.project.dir) } : {}),
        ...(this.compactionContext ? { compactionContext: this.compactionContext } : {}),
        ...(this.repoMap ? { repoMap: this.repoMap } : {}),
      })
    }
    const prepared = await prepareIterationContext({
      chatId: run.chatId,
      turn: s.turn,
      transcript: s.transcript,
      messages: s.messages,
      getTools: () => s.tools,
      context: cfg.policy.context,
      budget,
      settings,
      lastRequestAt,
      cacheTtlSeconds,
      retainedAfterCompaction: retainedAfterCompaction.get(run.chatId),
      noteRetained: tokens => { retainedAfterCompaction.set(run.chatId, tokens) },
      // ARCH7 §2.6 (7.6): хук проекта SessionStart:compact после компакции.
      afterCompaction: () => runSessionStartCompactHooks(this.project.settings.hooks, this.project.dir, run.abort.signal),
      isCacheCold: cacheSwitchedCold || isColdByTtl,
      computeLiveStaleEcon: isCold => liveStaleEconomics(s.turn.lease.client.provider, s.chat.tasks ?? [], s.records, cacheSwitchedCold || isCold),
      turnSystemMessage: s.turnSystemMessage,
      hasPreparedRequest: !!run.prepared,
      projectDir: this.project.dir,
      iter,
      signal: run.abort.signal,
      logger: port.deps.host.logger,
      emitNote: text => port.emit(run, { type: "note", text }),
      buildState,
      setCompactionState: text => { s.compactionState = text },
      prepareEconomy: (frozen, frozenPolicy) => port.prepareEconomy(run.chatId, frozen, s.tools, s.turn.lease.contextTokens, budget.outputNeed, run.abort.signal, run, undefined, false, budget, frozenPolicy, false, false, s.turn.lease, true),
      compactionClient: () => port.compactionClient(run, s.turn.lease.client),
      reviewStep: run.prepared ? (economyChanged, outgoing, currentTools) => this.reviewStep(economyChanged, outgoing, currentTools) : undefined,
      countTokensExact: s.turn.lease.client.countTokens ? async (frozen, frozenTools, signal) => s.turn.lease.client.countTokens!({ messages: frozen, tools: frozenTools, signal }) : undefined,
      needsExactCount: (estimate, policyNow) => {
        const provider = s.turn.lease.client.provider
        if (!provider.baseUrl || provider.accountAuth === "chatgpt") return false
        const host = new URL(provider.baseUrl).hostname
        if (!["api.anthropic.com", "api.openai.com"].includes(host)) return false
        return Date.now() > s.counters.countTokensCooldown && needsExactCount(estimate, policyNow, iter, host)
      },
      onCountError: error => {
        if (error instanceof ProviderError && error.status === 429) s.counters.countTokensCooldown = Date.now() + 60000
        port.deps.host.logger.warn(`[context] event=count-unavailable error=${String(error)}`)
      },
      // ARCH7 7.1: скелеты компакции — тот же провайдер, что у Skeleton Guard (кодовый индекс).
      codeOutline: cfg.policy.context.indexSkeletons ? skeletonProvider(this.project.dir, () => cfg.runtime.codeIndex).forCompaction : undefined,
      archive: message => archiveContextAsync(run.chatId, message),
      onProviderCompactionUsage: completion => completion.cost ?? (s.turn.lease.client.provider.freeTokens ? 0 : s.turn.lease.client.provider.pricing ? completionCost(completion.usage, s.turn.lease.client.provider) : null),
      currentUserMessage: s.currentUserMessage,
      onWorkingSet: (files, iteration) => { run.workingSetPaths = new Set(files); run.workingSetIteration = iteration },
      // X14 (cheap-summary): сводка хвоста хода моделью пула summary/воркеров, токены учитываются в ходе.
      cheapSummary: cfg.policy.context.cheapModelSummary ? leaseSummaryGenerate({ acquire: (role, tokens, forced, opts) => port.deps.acquire(role, tokens, forced, opts), complete: (lease, options) => port.meteredCompletion(run, lease.client, options, true) }) : undefined,
    })
    if (!prepared) return null
    // Манипуляционная проверка X14: сводка хвоста дешёвой моделью действительно сжала контекст.
    if (prepared.stages.includes("cheap-summary")) port.emit(run, methodActivationEvent("cheap-summary", `итерация ${iter}`))
    if (prepared.maxOutputTokens !== undefined && run.prepared) run.prepared.maxOutputTokens = prepared.maxOutputTokens
    const outgoing = prepared.outgoing
    run.liveContext = { policy: prepared.policy, estimatedInput: prepared.countInput(outgoing), estimateSource: budget.estimateSource, ephemeralState: prepared.stateContent, providerName: s.turn.lease.client.provider.protocol === "anthropic" ? "Anthropic" : "OpenAI" }
    const requestOutputTokens = Math.min(run.prepared?.maxOutputTokens ?? s.turn.lease.maxOutputTokens, prepared.snapshot.maxOutputTokens)
    const liveBlocks = requestBlocks(outgoing, s.tools, -1)
    for (const block of liveBlocks) if (block.kind === "image") block.imageTokens = visionTokensFor(imageDimsFromBase64(block.content))
    run.requestMetrics = { source: "live", ...measureRequestBlocks(liveBlocks), contextTokens: s.turn.lease.contextTokens, maxOutputTokens: run.prepared?.maxOutputTokens ?? s.turn.lease.maxOutputTokens }
    // ТЗ(13) H0: состав запроса по каждому основному запросу хода.
    run.usageMeter.observeComposition(requestCompositionFromBlocks(liveBlocks))
    // ТЗ-АРХ-1 (§3.2.5): post-condition валидатор протокола перед отправкой.
    const integrity = s.transcript.assertProtocolIntegrity()
    if (!integrity.ok) port.deps.host.logger.warn(`[transcript] protocol integrity before request (iter ${iter}): ${integrity.problems.join("; ")}`)
    return { ...prepared, budget, budgetKey, t0, tokensBeforeEconomy, requestOutputTokens }
  }

  /** REVIEW_GATE: пауза до проверки состава пользователем (повторный снимок после правок). */
  private async reviewStep(economyChanged: boolean, outgoingCurrent: ChatMessage[], currentTools: Parameters<TurnEnginePort["reviewRequest"]>[3]) {
    const { run, s, port } = this
    const prepared = run.prepared!
    const applyReviewed = (reviewed: { messages: ChatMessage[]; tools: typeof currentTools; maxOutputTokens: number }) => {
      retainReviewedSelection(s.transcript, outgoingCurrent, reviewed.messages)
      s.tools = [...reviewed.tools]
      s.toolDescByName.clear()
      s.tools.forEach(t => s.toolDescByName.set(t.name, t.description))
      prepared.maxOutputTokens = reviewed.maxOutputTokens
      return { outgoing: reviewed.messages, maxOutputTokens: reviewed.maxOutputTokens }
    }
    if (economyChanged && run.economyReviewedHash !== economyHash(outgoingCurrent) && !prepared.reviewEachStep) {
      const reviewed = await port.reviewRequest(run, s.turn.lease, outgoingCurrent, currentTools, s.chat.reasoningEffort)
      if (!reviewed || run.finished) return null
      const applied = applyReviewed(reviewed)
      run.economyReviewedHash = economyHash(reviewed.messages)
      return applied
    }
    if (prepared.reviewEachStep) {
      // ARCH7 7.6b (X7): предпросмотр запроса — с тем же усилием, что уйдёт в callModel.
      const effort = turnReasoningEffort(s.forcedModel === this.model ? s.chat.reasoningEffort : undefined, s.config.runtime.experiments.phaseEffort, outgoingCurrent, s.config.policy.access.readOnly)
      const reviewed = await port.reviewRequest(run, s.turn.lease, outgoingCurrent, currentTools, effort)
      if (!reviewed || run.finished || run.abort.signal.aborted) return null
      return applyReviewed(reviewed)
    }
    return { outgoing: outgoingCurrent }
  }

  /** ADMIT_REQUEST: резерв бюджета ДО транспорта + неизменяемый PreparedRequest. */
  private admitRequest(prepared: PreparedIteration) {
    const { run, s, port } = this
    const outgoing = prepared.outgoing
    const snapNow = run.usageMeter.snapshot()
    const consumedNow = snapNow.weightedWorkingInputIncomplete ? null : snapNow.weightedWorkingInputTokens
    const usedNow = consumedNow ?? snapNow.inputTokens
    // ТЗ V39-06: явный лимит хода/цели — жёсткий (журнал ЦЕЛИ, каждая попытка).
    const hardTurnLimit = s.config.limits.inputTokens !== null
    const reserveInput = Math.max(prepared.countInput(outgoing), estimateBodyInputTokens({ messages: outgoing, tools: s.tools }))
    const provider = s.turn.lease.client.provider
    const reserveCost = provider.freeTokens ? 0 : provider.pricing ? (reserveInput * provider.pricing.inputPer1M + prepared.requestOutputTokens * provider.pricing.outputPer1M) / 1_000_000 : null
    const ledgerRefusal = hardTurnLimit || s.config.limits.cost !== null ? run.ledger?.check(reserveInput, reserveCost) ?? null : null
    if (ledgerRefusal) {
      port.emit(run, { type: "note", text: `запрос не отправлен — ${ledgerRefusal}. ${run.ledger?.summary() ?? ""}. Повтор того же запроса упрётся в тот же лимит: поднимите лимит, сократите контекст или начните новую цель.` })
      this.finishWith("budget", s.finalText || `Работа остановлена до отправки запроса: ${ledgerRefusal}.`)
      return null
    }
    // ТЗ V39-06: льготный первый запрос — только у мягкого (вычисляемого) бюджета.
    if (usedNow > 0 && !hardTurnLimit) {
      const budgetNow = this.softBudget()
      const reserved = usedNow + prepared.countInput(outgoing)
      if (reserved > budgetNow) {
        port.emit(run, { type: "note", text: `бюджет входных токенов хода: следующий запрос (${prepared.countInput(outgoing)} входных) выйдет за предел (${reserved} > ${budgetNow}) — ход остановлен ДО отправки` })
        this.finishWith("budget", s.finalText || budgetStopText(usedNow, budgetNow))
        return null
      }
    }
    // ТЗ V39-09: финальный снимок того, что разрешено отправить; каждая попытка — по нему.
    const preparedRequest = freezePreparedRequest({
      messages: outgoing,
      tools: s.tools,
      model: provider.model,
      maxOutputTokens: prepared.requestOutputTokens,
      revision: run.reviewRevision ?? run.prepared?.revision ?? null,
      reviewed: !!run.prepared,
      inputEstimate: prepared.countInput(outgoing),
      inputLimit: prepared.snapshot.inputLimit,
      maxRequestBytes: prepared.budget.capabilities.maxRequestBytes,
    })
    const attemptState: AttemptAdmissionState = {}
    return { preparedRequest, attemptState }
  }

  /** CALL_LLM: транспорт; повторы адаптера проходят тот же admitNetworkAttempt. */
  private async callModel(iter: number, prepared: PreparedIteration, admitted: NonNullable<ReturnType<TurnStepEngine["admitRequest"]>>, preview: { text: string; lastAt: number; attempts: number }): Promise<WorkerCompletion> {
    const { run, s, port } = this
    const lease = s.turn.lease
    const outgoing = prepared.outgoing
    // ARCH7 7.6b (X7, методика phase-effort): без явного выбора пользователя — усилие по фазе задачи.
    const effort = turnReasoningEffort(s.forcedModel === this.model ? s.chat.reasoningEffort : undefined, s.config.runtime.experiments.phaseEffort, outgoing, s.config.policy.access.readOnly)
    // Аудит c22 (P1-2): белый список planMode — чтение, обёртки, разведка, трекер, ask_user.
    const allowedToolNames = s.config.policy.access.readOnly
      ? s.tools.filter(tool => isReadOnlyTool(tool.name, tool.description) || tool.name === "call_tool" || tool.name === "batch_call" || tool.name === "search_tools"
        || toolParts(tool.name).tool === "delegate_explore" || tool.name.startsWith(TASK_TOOL_PREFIX) || tool.name.startsWith(NOTES_TOOL_PREFIX) || tool.name === ASK_USER_TOOL.name).map(tool => tool.name)
      : undefined
    // Anthropic отсчитывает TTL кэша от начала запроса.
    const requestStartedAt = Date.now()
    const completion = await raceAbort(port.meteredCompletion(run, lease.client, {
      cacheKey: run.chatId,
      allowedToolNames,
      messages: outgoing,
      admitAttempt: (body, info) => { admitNetworkAttempt(admitted.preparedRequest, body, info, admitted.attemptState) },
      onRequestBody: body => {
        const reason = preview.attempts++ ? "Повтор адаптера с изменением параметров" : run.nextRequestReason ?? (iter === 0 ? "Первый запрос" : "Следующий шаг")
        try { recordRequest(run.chatId, lease.providerId, lease.model, body, { runId: run.runId, revision: run.reviewRevision ?? run.prepared?.revision, reason }) }
        catch (error) { port.deps.host.logger.warn(`Не удалось сохранить запрос: ${String(error)}`) }
      },
      onTextDelta: delta => {
        if (run.finished || run.abort.signal.aborted) return
        preview.text += delta
        run.previewText = splitThinking(preview.text).text
        if (Date.now() - preview.lastAt >= 50) {
          preview.lastAt = Date.now()
          port.emit(run, { type: "assistant-preview", text: run.previewText })
        }
      },
      tools: s.tools.length ? s.tools : undefined,
      signal: run.abort.signal,
      maxOutputTokens: prepared.requestOutputTokens,
      contextBudget: prepared.snapshot,
      contextPolicy: prepared.policy,
      ephemeralState: prepared.stateContent,
      reasoningEffort: effort,
    }), run.abort.signal)
    await recordCompletionUsage({ emit: event => port.emit(run, event), logger: port.deps.host.logger }, { run, tools: s.tools, lease: s.turn.lease, economyMetrics: s.config.policy.context.economyMetrics }, prepared, completion, requestStartedAt, effort)
    return completion
  }

  /** EVALUATE_REPLY (подготовка): мысли, tool-вызовы, ответ модели хода. */
  private acceptCompletion(completion: WorkerCompletion): RequestVerdict {
    const { run, s, port } = this
    const split = splitThinking(completion.text)
    const thinkingNow = [completion.reasoning?.trim(), split.thinking].filter(Boolean).join("\n\n")
    if (thinkingNow) {
      s.thinking += (s.thinking ? "\n\n" : "") + thinkingNow
      port.emit(run, { type: "thinking", text: thinkingNow })
    }
    const toolCalls = completion.toolCalls
    if (completion.reasoningState?.responsesReasoning?.some(item => item.type === "compaction")) {
      for (let index = 0; index < s.messages.length; index++) if (s.messages[index].role !== "system") s.transcript.patchAt(index, { economyServerCompacted: true })
    }
    s.lastModelReply = { role: "assistant", content: split.text, toolCalls: toolCalls.length ? toolCalls : undefined, reasoningState: completion.reasoningState, thinkingBlocks: completion.thinkingBlocks }
    s.counters.rateWaits = 0
    return { kind: "ok", text: split.text, toolCalls, diagnostics: completion.responseDiagnostics }
  }

  /** Учёт серии провалов: «switch» — модель сменена, «stop» — потолок без замены. */
  private noteToolOutcome(ok: boolean): "go" | "switch" | "stop" {
    const { run, s, port } = this
    if (ok) { s.counters.consecToolFails = 0; return "go" }
    s.counters.consecToolFails++
    if (s.counters.consecToolFails < MAX_CONSEC_TOOL_FAILS) return "go"
    const prev = this.model
    s.turn.lease.failure(new Error(`${s.counters.consecToolFails} проваленных вызовов инструментов подряд — модель не справляется с tool calling`))
    const next = port.deps.acquire(s.turn.poolRole, s.estimateTokens(), s.forcedModel, { requireVision: s.requireVision, requireTools: s.tools.length > 0 })
    if (next && `${next.providerId}/${next.model}` !== prev) {
      s.turn.switchLease(next)
      s.counters.consecToolFails = 0
      port.emit(run, { type: "note", text: `модель ${prev} провалила ${MAX_CONSEC_TOOL_FAILS} вызова инструментов подряд — заменена на ${next.providerId}/${next.model}` })
      port.emit(run, { type: "endpoint", providerId: next.providerId, model: next.model })
      return "switch"
    }
    port.emit(run, { type: "note", text: `модель провалила ${s.counters.consecToolFails} вызовов инструментов подряд, замены в пуле нет — ход остановлен` })
    return "stop"
  }

  /** Остаток квоты файрвола ROUTER для префетча (та же арифметика, что у диспетчера). */
  private prefetchFirewall(): { calls: number; tokens: number; reserve: number } {
    const s = this.s
    if (!(s.config.runtime.routerReadFirewall && this.project.settings.poolMode === "router" && s.canDelegate && !lastDelegateRecordFailed(s.records))) return { calls: Infinity, tokens: Infinity, reserve: 0 }
    const directNow = routerDirectBudget(s.records)
    const recentReadTokens = s.records
      .filter(record => !record.isError && isReadOnlyCall({ name: record.name, arguments: JSON.parse(record.args || "{}") as Record<string, unknown> }))
      .slice(-8)
      .map(record => estimateTextTokens(record.result))
    return {
      calls: directNow.tokens >= s.routerDirectTokens ? 0 : Math.max(0, s.routerDirectCalls - directNow.calls),
      tokens: Math.max(0, s.routerDirectTokens - directNow.tokens),
      // P1-04: резерв объёма — медиана недавних read-результатов (floor 2k).
      reserve: Math.max(2_000, Math.ceil(median(recentReadTokens) || 2_000)),
    }
  }

  /** PLAN_TOOLS → EXECUTE_TOOLS → INGEST_RESULTS (единый каркас ToolExecutor). */
  private executeTools(iter: number, completionText: string, toolCalls: ToolCall[]): Promise<StepVerdict> {
    // S21, Д16-бис: инструменты хаба (patch-syntax-check, bash-filter) читают методики
    // глобально — исполнение батча идёт под переопределением проекта (рука A/B живого стенда).
    return withProjectExperiments(this.project.settings.experiments, () => this.executeToolsInner(iter, completionText, toolCalls))
  }

  private async executeToolsInner(iter: number, completionText: string, toolCalls: ToolCall[]): Promise<StepVerdict> {
    const { run, s, port } = this
    const chat = s.chat
    const project = this.project
    const cfg = s.config
    if (completionText) port.emit(run, { type: "assistant-text", text: completionText })
    s.messages.push({ ...s.lastModelReply, role: "assistant", content: completionText, toolCalls })
    const argsForCall = (call: ToolCall) => argsForToolCall(call, s.turn.poolRole, { providerId: s.turn.lease.providerId, model: s.turn.lease.model }, cfg.policy.context.delegateEconomy)
    const needsConfirm = (call: ToolCall, desc: string | undefined) => needsToolConfirm(chat, cfg.confirmMode, call, desc, port.deps.withinBoundaries)
    const firewall = this.prefetchFirewall()
    const accessPlan = {
      turnCatalog: s.turnCatalog,
      turnVisibility: { ...s.turnVisibility, hasUnresolvedRecovery: unresolvedToolActions(run.chatId).length > 0 },
      tools: s.tools,
      restrictToPublished: !!run.prepared || s.turnVisibility.requestExclusions.size > 0,
      poolMode: project.settings.poolMode,
      workerScoutAvailable: cfg.toolAccessPlan.workerScoutAvailable,
    }
    const prefetched = await prefetchParallelReads({
      run, chat, project, readOnly: cfg.policy.access.readOnly, tools: s.tools, toolCalls, toolDescByName: s.toolDescByName, skipRestOfBatch: false,
      poolRole: s.turn.poolRole, lease: s.turn.lease, host: port.deps.host,
      workerScoutAvailable: () => cfg.toolAccessPlan.workerScoutAvailable,
      needsConfirm, emit: event => port.emit(run, event), trackToolIo: promise => port.trackToolIo(chat.id, promise), argsForCall,
      firewallRemainingCalls: firewall.calls, firewallRemainingTokens: firewall.tokens, firewallReserveTokensPerCall: firewall.reserve,
      skeletonGuard: { cache: s.batchState.skeletonGuardCache, settings: cfg.runtime.codeIndex, intercepted: s.batchState.skeletonIntercepted },
      // ТЗ V39-09: единый план допуска и РЕАЛЬНЫЙ cap вставки как резерв вызова.
      accessPlan,
      reserveTokensFor: call => {
        const insertionBudget = s.contextBudgets.get(this.model) ?? budgetForProvider(s.turn.lease.client.provider, s.turn.lease.contextTokens, s.turn.lease.maxOutputTokens)
        const inner = effectiveCalls(call)
        const primary = inner.length === 1 ? inner[0]! : call
        const cap = arrivalCapForInsertion({ budget: insertionBudget, messages: s.messages, tools: s.tools, context: cfg.policy.context, settings: cfg.runtime.economyProfile, kind: toArrivalKind(resultKind(primary.name, ""), primary.name), toolName: primary.name, resultText: "" })
        return Math.ceil(cap * 1.05) + 200
      },
      committedCallIds: new Set(s.records.map(record => record.callId)),
    })
    const batchCtx: ToolBatchContext = {
      run, chat, project, transcript: s.transcript, messages: s.messages, tools: s.tools, toolDescByName: s.toolDescByName,
      records: s.records,
      turnCatalog: s.turnCatalog, turnVisibility: s.turnVisibility, loopGuard: s.loopGuard, prefetched, contextBudgets: s.contextBudgets,
      state: s.batchState,
      config: cfg,
      supervised: s.supervised, canDelegate: s.canDelegate,
      routerReadFirewall: cfg.runtime.routerReadFirewall, routerDirectTokens: s.routerDirectTokens, routerDirectCalls: s.routerDirectCalls,
      codeIndexSettings: cfg.runtime.codeIndex, forcedModel: s.forcedModel, requireVision: s.requireVision, currentUserMessage: s.currentUserMessage,
      finalText: s.finalText, turnThinking: s.thinking,
      turn: s.turn,
      loopGuardStopText: LOOP_GUARD_STOP_TEXT,
      emit: event => port.emit(run, event),
      host: port.deps.host,
      acquire: (pool, tokens, forced, opts) => port.deps.acquire(pool, tokens, forced, opts),
      noteToolOutcome: ok => this.noteToolOutcome(ok),
      checkpoint: s.checkpoint,
      commitTurnRuntimeSync: chatValue => port.repo.commitTurnRuntimeSync(chatValue),
      estimateTokens: s.estimateTokens,
      unresolvedActions: () => unresolvedToolActions(run.chatId),
      recoveryContext: () => recoveryContext(run.chatId),
      leaseModel: () => this.model,
      liveContinuation: () => run.liveContinuation === true,
      taskId: () => s.taskId,
      currentIter: () => iter,
      finishToolAction: callId => { try { finishToolAction(chat.id, run.runId, callId, "completed") } catch (error) { port.deps.host.logger.warn(`Не удалось закрыть действие: ${String(error)}`) } },
      argsForCall,
      applyTaskTool: (name: string, args) => port.applyTaskTool(run, chat, name === "tasks__advance" ? "tasks__advance" : "tasks__set", args),
      askQuestion: (callId, question, options) => port.askQuestion(run, chat, callId, question, options),
      askConfirm: (call, argsJson) => port.askConfirm(run, chat, call, argsJson, s.taskId),
      needsConfirm,
      describeImagesViaVisionPool: images => port.describeImagesViaVisionPool(run, images, s.turn.poolRole, s.batchState.visionDelegations),
      hydrateScoutTargets: resultText => hydrateScoutTargets(resultText, project.dir, dir => codeIndexFor(dir, () => cfg.runtime.codeIndex)),
      trackToolIo: promise => port.trackToolIo(chat.id, promise),
      workerScoutAvailable: () => cfg.toolAccessPlan.workerScoutAvailable,
      toolFailCapText: s.finalText || "Модель зациклилась на ошибочных вызовах инструментов, замены в пуле нет. Смените модель или расширьте пул.",
      // ТЗ-АРХ-2 (§3.4.2): контрольная точка Надзирателя после tasks__advance.
      afterTaskAdvanceCommit: s.supervised ? async (call, closed) => {
        const vetoed = await s.supervisor.onTaskAdvance(call.id, closed, s.records, s.finalText)
        run.abort.signal.throwIfAborted()
        return vetoed ? { skipRestOfBatch: true } : {}
      } : undefined,
    }
    const batch = await executeToolBatch(toolCalls, batchCtx)
    s.batchState.loopGuardStop = batchCtx.state.loopGuardStop
    if (batch.stopReason) {
      // Батч закрыт заглушками в finally каркаса (A-08) — финал безопасен для протокола.
      if (batch.stopReason === "loop-guard") port.emit(run, { type: "note", text: "loop-guard: вызовы повторяются без продвижения после подсказки — ход остановлен, состояние задач сохранено" })
      this.finishWith(batch.stopReason, batch.stopText ?? s.finalText)
      return "stop"
    }
    // ТЗ(13) H4: ход дольше 2,5× медианы успешных — подсказка в эфемерный <state>, один раз.
    const durations = chat.messages.flatMap(m => m.role === "assistant" && m.endReason === "final" && typeof m.turnDurationMs === "number" ? [m.turnDurationMs] : [])
    if (cfg.runtime.experiments.loopGuard && !s.notes.loopGuardTurnHinted && longTurnHintNeeded(Date.now() - s.turnStartedAt, durations)) {
      s.notes.loopGuardTurnHinted = true
      port.emit(run, { type: "note", text: "loop-guard: ход идёт заметно дольше типичного для этого проекта — проверь, не зациклился ли ты, и заверши или спроси пользователя" })
      s.notes.longTurn = LONG_TURN_NOTE
    }
    return "continue"
  }
}
