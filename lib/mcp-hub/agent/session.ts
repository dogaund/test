/**
 * AgentSessionService — ФАСАД жизненного цикла чатов Coding Agent (ARCH5 §3.3.2).
 *
 * Здесь остаются только: реестр ходов и SSE-подписки (subscribe/emit),
 * submitUserMessage/startTurn/stopTurn, ответы пользователя (confirm/ask/
 * review → TurnInputEvent), предпросмотр/сжатие (делегировано в
 * SessionContextService) и запуск ядра хода.
 *
 * Логика хода — единый конвейер core/turn-engine.ts (TurnStepEngine):
 *   INIT → PREPARE_CONTEXT → ADMIT_REQUEST → CALL_LLM → EVALUATE_REPLY →
 *   PLAN/EXECUTE_TOOLS → INGEST_RESULTS → COMMIT_TURN (core/turn-commit.ts).
 * Жизнь цели — единственный чистый reduceGoal (core/goal/machine)
 * и отдельный ContinuationScheduler (core/continuation-scheduler) с инъекцией
 * часов и autoStart (unit-тесты: autoStart:false + ручной tick()).
 *
 * События хода буферизуются в памяти: SSE-подписчик, пришедший позже старта
 * (или переоткрывший вкладку), получает реплей с начала хода. Обрыв соединения
 * ход не убивает — убивает только явный stopTurn.
 */
import crypto from "node:crypto"
import type { CompleteOptions } from "@/lib/mcp-hub/delegate/llm-client"
import type { ChatMessage, ToolCall, ToolDef } from "@/lib/mcp-hub/protocol"
import type { AgentAttachment, AgentChat, AgentProject, ToolCallRecord } from "./types"
import type { RequestMetrics } from "./request-metrics"
import type { RequestReview, RequestSelection, RequestTextPart } from "./request-preview"
import type { ContextBudget } from "./context-budget"
import { externalizeToolImages } from "./chat-pages"
import { getChat, getChatMetadata, getProject, recoverAbandonedChat, titleFromText } from "./store"
import { codeIndexFor } from "../code-index/service"
import { completionSpecOf, type TurnPolicy } from "./core/policy/build"
import { modeOf, storedModeDelta, type ModeSelection, type StoredModeFlags } from "./core/policy/mode"
import { readCodeIndexSettings, readExperiment, readUserSettings, withProjectExperiments } from "./core/policy/settings-snapshot"
import { experimentAgentTools } from "../experiment-tools"
import { TurnUsageMeter } from "./turn-usage"
import { chatRepository } from "./core/chat-repository"
import { sessionSchemaTools } from "./core/session-schema-tools"
import { ToolCatalog, type ToolVisibilityContext } from "./core/tool-catalog"
import { buildTurnConfig } from "./core/turn-config"
import { TurnStepEngine } from "./core/turn-engine"
import type { TurnEnginePort } from "./core/turn-init"
import { commitTurn, type TurnCommitOutcome, type TurnCommitPort } from "./core/turn-commit"
import { ContinuationScheduler } from "./core/continuation-scheduler"
import { continuationClaimId, updateGoal, type Clock } from "./core/goal/machine"
import { claimInputsOf, goalOf } from "./core/goal/record"
import { meteredCompletion, compactionClient, reviewRequest, reviewedAuxiliaryCompletion, type TransportPort } from "./core/turn-transport"
import { describeImagesViaVisionPool } from "./core/vision-delegation"
import { runSupervisorReview } from "./core/supervisor-review"
import { applyTaskToolLocal } from "./core/session-tools"
import { runConfirmFlow } from "./core/confirm-flow"
import { lastRealStoredUserIndex } from "./core/transcript"
import { deriveGoalSpec, type GoalSpec } from "./core/goal-spec"
import { SessionContextService } from "./session-context"
import { buildAgentMessages } from "./request-builder"
import { unresolvedToolActions } from "./tool-action-journal"
import { cancelEconomyPreparations } from "./token-economy-flight"
import { estimateChatContext, type ActiveRun, type AgentDeps, type AgentEvent, type EndpointLease, type Sink } from "./session-utils"

/* ТЗ-АРХ-1 (§4.1): публичный API session.ts сохранён реэкспортом (роуты, тесты, restore). */
export * from "./session-utils"

/**
 * ARCH5 §3.2.1: динамические изменения во время хода — ТОЛЬКО типизированные
 * события (без хаотичных перечитываний диска getChat() в цикле).
 */
export type TurnInputEvent =
  | { type: "persist-mode"; enabled: boolean }
  | { type: "confirm"; callId: string; approved: boolean; alwaysAllow?: boolean }
  | { type: "question"; callId: string; answer: string }

/** ARCH5 §4.3: инъекции для детерминизма (unit-харнес: оба false). */
export interface AgentSessionOptions {
  /** Интервальный планировщик продолжений (прод — true; unit — false + ручной tick()). */
  schedulerAutoStart?: boolean
  /** Фоновый прогрев кодового индекса на каждом startTurn (прод — true). */
  warmupCodeIndex?: boolean
  clock?: Clock
}

const RESTART_NOTE = "Ход был прерван перезапуском сервера — ответ записан, но выполнение не продолжится. Отправьте сообщение заново."

export class AgentSessionService {
  readonly chatBudgets = new Map<string, Map<string, ContextBudget>>()
  readonly compactions = new Map<string, AbortController>()
  private runs = new Map<string, ActiveRun>()
  /** Stop may reach the server before the message POST has finished reading its body. */
  private cancelledStarts = new Map<string, { chatId: string; at: number }>()
  /** ТЗ-АРХ-1 (Столп 5): единый репозиторий записи чатов. */
  readonly repo = chatRepository()
  /** c16 (P1-7): незавершённые вызовы инструментов по чатам («зомби-I/O»). */
  private toolIoInFlight = new Map<string, Set<Promise<unknown>>>()
  /** ARCH5 §3.3.1: планировщик продолжений — отдельный контроллер. */
  readonly scheduler: ContinuationScheduler
  private readonly context: SessionContextService
  private readonly transport: TransportPort
  private readonly enginePort: TurnEnginePort
  private readonly commitPort: TurnCommitPort
  private readonly unsubscribeCommits: () => void

  constructor(readonly deps: AgentDeps, private readonly options: AgentSessionOptions = {}) {
    this.transport = { emit: (run, event) => this.emit(run, event), logger: deps.host.logger }
    this.context = new SessionContextService({
      deps, runs: this.runs, chatBudgets: this.chatBudgets, compactions: this.compactions,
      toolsForTurn: (project, policy, chatId) => this.toolsForTurn(project, policy, chatId),
      buildMessages: (chat, project, policy, canDelegate, textParts, tools) => this.buildMessages(chat, project, policy, canDelegate, textParts, tools),
      emit: (run, event) => this.emit(run, event),
      auxiliaryCompletion: (run, lease, opts) => reviewedAuxiliaryCompletion(this.transport, run, lease, opts),
    })
    this.scheduler = new ContinuationScheduler({
      isRunning: chatId => this.runs.has(chatId),
      reconcileRunStatus: chatId => this.reconcileRunStatus(chatId),
      startTurn: (chatId, opts) => this.startTurn(chatId, opts),
      logger: deps.host.logger,
    }, this.repo, { autoStart: options.schedulerAutoStart !== false, clock: options.clock })
    // ТЗ-АРХ-1 (B-06): тумблер «Добиваться окончания» доходит до идущего хода событием
    // ПОСЛЕ успешной записи (afterCommit), а не перечитыванием диска.
    this.unsubscribeCommits = this.repo.onAfterCommit((chatId, chat) => {
      if (this.runs.has(chatId)) this.applyTurnInput(chatId, { type: "persist-mode", enabled: completionSpecOf(modeOf(chat)).continueAcrossTurns })
    })
    this.enginePort = this.buildEnginePort()
    const currentRepo = () => this.repo
    this.commitPort = {
      get repo() { return currentRepo() },
      logger: deps.host.logger,
      emit: (run, event, final) => this.emit(run, event, final),
      schedule: chatId => this.scheduler.schedule(chatId),
      inFlightToolIo: chatId => this.toolIoInFlight.get(chatId),
      evictSnapshots: taskId => this.deps.host.evictSnapshots?.(taskId),
      release: run => { if (this.runs.get(run.chatId) === run) this.runs.delete(run.chatId) },
    }
  }

  /** ARCH5 §4.3: полное освобождение — таймер планировщика, хуки репозитория, сжатия. */
  dispose(): void {
    this.scheduler.dispose()
    this.unsubscribeCommits()
    for (const abort of this.compactions.values()) abort.abort()
  }

  isStartCancelled(chatId: string, requestId?: string): boolean {
    if (!requestId) return false
    return this.cancelledStarts.get(requestId)?.chatId === chatId
  }

  /** c16 (P1-7): регистрация живого вызова инструмента чата. */
  private trackToolIo(chatId: string, promise: Promise<unknown>): void {
    let set = this.toolIoInFlight.get(chatId)
    if (!set) { set = new Set(); this.toolIoInFlight.set(chatId, set) }
    const tracked = promise.then(() => {}, () => {})
    const bucket = set
    bucket.add(tracked)
    tracked.finally(() => {
      bucket.delete(tracked)
      if (!bucket.size && this.toolIoInFlight.get(chatId) === bucket) this.toolIoInFlight.delete(chatId)
    })
  }

  /** ТЗ-АРХ-4-АУДИТ (P1-06): settled=false — потолок истёк, а I/O ещё жив (исход НЕИЗВЕСТЕН). */
  private async waitForToolIo(chatId: string, timeoutMs = 30_000): Promise<{ settled: boolean }> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const set = this.toolIoInFlight.get(chatId)
      if (!set?.size) return { settled: true }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { settled: false }
      await Promise.race([Promise.all([...set]), new Promise<void>(resolve => setTimeout(resolve, Math.min(remaining, 5000)))])
    }
  }

  /** Идёт ли сейчас ход в чате (running или ожидание подтверждения). */
  isRunning(chatId: string): boolean {
    return this.runs.has(chatId)
  }

  hasActiveRuns(): boolean { return this.runs.size > 0 }

  /**
   * Лечит «зависший» статус на диске: статус активен, а живого хода в реестре
   * процесса нет — значит он мёртв (краш/рестарт), сбрасываем в idle.
   */
  reconcileRunStatus(chatId: string): boolean {
    if (this.runs.has(chatId)) return false
    if (!["running", "awaiting-confirm"].includes(getChatMetadata(chatId)?.runStatus ?? "idle")) return false
    const healed = recoverAbandonedChat(chatId)
    // c17 (D-02): восстановленный чат с continuation сразу попадает в индекс планировщика.
    if (healed) this.notifyContinuationScheduled(chatId)
    return healed
  }

  /** Индекс чатов, ждущих продолжения (диагностика; владелец — ContinuationScheduler). */
  get continuationIndex(): ReadonlySet<string> {
    return this.scheduler.scheduled
  }

  /** c17 (D-02): чат получил continuation ВНЕ хода — немедленно в индекс планировщика. */
  notifyContinuationScheduled(chatId: string): boolean {
    return this.scheduler.notify(chatId)
  }

  /** Подписка на события хода (реплей буфера). Возвращает отписку; null — хода нет. */
  subscribe(chatId: string, sink: Sink, cursor?: { runId: string; eventId: number }): (() => void) | null {
    const run = this.runs.get(chatId)
    if (!run) return null
    const first = run.events[0]?.eventId ?? run.sequence + 1
    if (cursor && cursor.runId === run.runId && cursor.eventId >= first - 1 && cursor.eventId <= run.sequence) {
      for (const ev of run.events) if ((ev.eventId ?? 0) > cursor.eventId) sink(ev)
    } else if (cursor || run.replayTruncated) {
      const stateTypes = new Set(["endpoint", "llm-wait", "tasks", "confirm-request", "question-request", "assistant-preview"])
      const events = [...run.events.filter(e => !stateTypes.has(e.type)), ...run.controls.values()]
        .sort((a, b) => (a.eventId ?? 0) - (b.eventId ?? 0))
      sink({ type: "snapshot", events, runId: run.runId, eventId: run.sequence })
    } else {
      for (const ev of run.events) sink(ev)
    }
    run.sinks.add(sink)
    return () => run.sinks.delete(sink)
  }

  /**
   * ARCH5 §3.2.1: ЕДИНАЯ точка входа динамики во время хода. false — некому
   * отвечать (нет хода/вопроса).
   */
  applyTurnInput(chatId: string, event: TurnInputEvent): boolean {
    const run = this.runs.get(chatId)
    if (event.type === "persist-mode") {
      if (!run || run.finished) return false
      run.liveContinuation = event.enabled
      return true
    }
    if (event.type === "confirm") {
      if (!run?.waiting || run.waiting.callId !== event.callId) return this.answerLostTurn(chatId, { role: "confirm-answer", callId: event.callId, approved: event.approved, alwaysAllow: event.alwaysAllow, at: Date.now() })
      const waiting = run.waiting
      run.waiting = null
      run.controls.delete("confirm-request")
      waiting.resolve({ approved: event.approved, alwaysAllow: event.alwaysAllow })
      return true
    }
    if (!run?.waitingQuestion || run.waitingQuestion.callId !== event.callId) return this.answerLostTurn(chatId, { role: "question-answer", callId: event.callId, answer: event.answer, at: Date.now() })
    const waiting = run.waitingQuestion
    run.waitingQuestion = null
    run.controls.delete("question-request")
    waiting.resolve(event.answer)
    return true
  }

  /** Ход потерян (перезапуск процесса): ответ в историю, подвисший статус снимается. */
  private answerLostTurn(chatId: string, answer: AgentChat["messages"][number]): boolean {
    const chat = getChat(chatId)
    if (!chat || chat.runStatus !== "awaiting-confirm") return false
    chat.messages.push(answer)
    chat.messages.push({ role: "system-note", text: RESTART_NOTE, at: Date.now() })
    chat.runStatus = "idle"
    this.repo.commitTurnRuntimeSync(chat)
    return true
  }

  /** Ответ пользователя на подтверждение. false — некому отвечать. */
  resolveConfirm(chatId: string, callId: string, approved: boolean, alwaysAllow?: boolean): boolean {
    return this.applyTurnInput(chatId, { type: "confirm", callId, approved, alwaysAllow })
  }

  /** Ответ пользователя на вопрос ask_user. false — некому отвечать. */
  resolveQuestion(chatId: string, callId: string, answer: string): boolean {
    return this.applyTurnInput(chatId, { type: "question", callId, answer })
  }

  /** Явная остановка хода кнопкой: мгновенная и безусловная (частичный текст сохраняется). */
  stopTurn(chatId: string, requestId?: string): boolean {
    this.compactions.get(chatId)?.abort()
    cancelEconomyPreparations(chatId)
    if (requestId) {
      this.cancelledStarts.set(requestId, { chatId, at: Date.now() })
      for (const [id, entry] of this.cancelledStarts) {
        if (Date.now() - entry.at > 60 * 60_000 || this.cancelledStarts.size > 1024) this.cancelledStarts.delete(id)
      }
    }
    // ARCH6 §3.3: USER_STOP — переход машины цели.
    const pendingChat = getChat(chatId)
    if (pendingChat && completionSpecOf(modeOf(pendingChat)).continueAcrossTurns) {
      if (updateGoal(pendingChat, { type: "USER_STOP", continueAcrossTurns: true }).changed) this.repo.commitTurnRuntimeSync(pendingChat, { continuationSource: "live" })
    }
    const run = this.runs.get(chatId)
    // Живого хода нет — возможно, статус «завис» после аварии: стоп его лечит.
    if (!run) return this.reconcileRunStatus(chatId)
    // Ожидания подтверждения/вопроса будим, чтобы цикл увидел abort.
    if (run.waiting) { const w = run.waiting; run.waiting = null; w.resolve({ approved: false }) }
    if (run.waitingQuestion) { const w = run.waitingQuestion; run.waitingQuestion = null; w.resolve("(ход остановлен пользователем)") }
    run.abort.abort()
    // Финал записывается немедленно; брошенный цикл дотлевает, его commit идемпотентно игнорируется.
    this.finishRun(run, { text: run.partialText + run.previewText, stopped: true, planTurn: run.planTurn === true, endReason: "aborted" })
    return true
  }

  /** Старт хода. Сообщение пользователя УЖЕ добавлено вызывающим API. false — ход уже идёт. */
  startTurn(chatId: string, opts?: { persistKick?: boolean; resumeAfterError?: boolean; requestId?: string; prepared?: { messages: ChatMessage[]; tools: ToolDef[]; revision?: string; maxOutputTokens?: number; reviewEachStep?: boolean } }): boolean {
    if (this.isStartCancelled(chatId, opts?.requestId)) return false
    this.compactions.get(chatId)?.abort()
    if (this.runs.has(chatId)) return false
    const chat = getChat(chatId)
    if (!chat) throw new Error(`чат не найден: ${chatId}`)
    const project = getProject(chat.projectId)
    if (!project) throw new Error(`проект не найден: ${chat.projectId}`)
    const run: ActiveRun = {
      usageMeter: new TurnUsageMeter(),
      chatId,
      prepared: opts?.prepared,
      abort: new AbortController(),
      events: [],
      runId: crypto.randomUUID(),
      sequence: 0,
      controls: new Map(),
      previewText: "",
      sinks: new Set(),
      waiting: null,
      waitingQuestion: null,
      startedAt: Date.now(),
      persistKicked: opts?.persistKick || undefined,
      resumeAfterError: opts?.resumeAfterError || undefined,
      partialText: "",
    }
    // ТЗ V39-07: раздельные виды запуска и идемпотентный claim (core/goal/machine).
    run.turnKind = opts?.resumeAfterError ? "transient-retry" : opts?.persistKick ? "auto-continue" : "user"
    const goal = goalOf(chat)
    run.claimId = continuationClaimId({ kind: run.turnKind, requestId: opts?.requestId, messageCount: chat.messages.length, lastMessageAt: chat.messages.at(-1)?.at, ...claimInputsOf(goal) })
    if (run.turnKind !== "user" && goal.lastClaim === run.claimId) return false
    this.runs.set(chatId, run)
    chat.runStatus = "running"
    chat.activeRunId = run.runId
    try { this.repo.commitTurnRuntimeSync(chat, { continuationSource: "live" }) } catch (err) { this.runs.delete(chatId); throw err }
    // ТЗ «Гибридный кодовый индекс», §4.2: фоновый прогрев индекса проекта.
    // ARCH5 §4.3: инъецируемая опция (unit-харнес — false: без SQLite Worker).
    if (this.options.warmupCodeIndex !== false) {
      const warmupSettings = readCodeIndexSettings()
      if (warmupSettings.enabled) void codeIndexFor(project.dir, () => warmupSettings).ensureIndexed().catch(() => {})
    }
    // Старт отложен на микрозадачу: вызвавший успеет подписаться на события.
    void Promise.resolve().then(() => this.loop(run, project).catch(err => {
      this.emit(run, { type: "error", message: err instanceof Error ? err.message : String(err) })
      // c16 (P1-5.3): признак хода-плана доходит до финала и на ошибке.
      this.finishRun(run, { text: "", error: err, planTurn: run.planTurn === true, endReason: "error" })
    }))
    return true
  }

  private emit(run: ActiveRun, ev: AgentEvent, final = false): void {
    if (run.finished && !final) return
    if (ev.type === "tool-end" && ev.images?.length) {
      try { ev = { ...ev, images: externalizeToolImages(run.chatId, ev.images) } } catch { /* inline fallback */ }
    }
    ev = { ...ev, runId: run.runId, eventId: ++run.sequence }
    if (["endpoint", "llm-wait", "tasks", "confirm-request", "question-request", "assistant-preview"].includes(ev.type)) run.controls.set(ev.type, ev)
    if (ev.type === "assistant-preview") run.previewText = ev.text
    if (ev.type === "tool-end") { run.controls.delete("confirm-request"); run.controls.delete("question-request") }
    if (ev.type === "assistant-preview" && run.events.at(-1)?.type === "assistant-preview") {
      run.events.pop(); run.eventBytes = (run.eventBytes ?? 0) - (run.eventSizes?.pop() ?? 0)
    }
    const bytes = JSON.stringify(ev).length * 2
    run.events.push(ev)
    ;(run.eventSizes ??= []).push(bytes)
    run.eventBytes = (run.eventBytes ?? 0) + bytes
    while (run.events.length > 1000 || run.eventBytes > 2 * 1024 ** 2) {
      run.events.shift(); run.eventBytes -= run.eventSizes.shift() ?? 0; run.replayTruncated = true
    }
    // Заметки пишутся в ленту СРАЗУ и в ТОТ ЖЕ живой объект чата хода
    // (run.liveChat): отдельная копия с диска затёрлась бы следующим коммитом.
    // После финала заметки не пишем (зомби-цикл после стопа).
    if (ev.type === "note" && !run.finished) {
      const chat = run.liveChat ?? getChat(run.chatId)
      if (chat) {
        chat.messages.push({ role: "system-note", text: ev.text, at: Date.now() })
        this.repo.commitTurnRuntimeSync(chat)
      }
    }
    // Частичный текст для мгновенного стопа.
    if (ev.type === "assistant-text") run.partialText += String((ev as { text?: unknown }).text ?? "")
    for (const sink of run.sinks) {
      try { sink(ev) } catch { /* мёртвый подписчик не роняет ход */ }
    }
  }

  /** ТЗ-c22 (E-01a): доступность read-only разведчика delegate_explore в worker/supervisor. */
  private workerScoutAvailable(project: AgentProject): boolean {
    if (project.settings.exploreSubagentInWorker === false) return false
    if (!readExperiment("explore-scout")) return false
    const info = this.deps.explainAcquire?.("worker", 0, null, { requireTools: true })
    return info ? info.toolCapable > 0 : false
  }

  /** Инструменты хода — единая матрица ToolCatalog (схемы = рантайм-разрешение, B-05). */
  private toolsForTurn(project: AgentProject, policy: TurnPolicy, chatId?: string): ToolDef[] {
    const ctx: ToolVisibilityContext = {
      poolMode: project.settings.poolMode,
      access: policy.access,
      hasUnresolvedRecovery: chatId ? unresolvedToolActions(chatId).length > 0 : false,
      workerScoutAvailable: this.workerScoutAvailable(project),
      allowedServers: project.settings.toolServers,
      codeIndexEnabled: true,
      requestExclusions: new Set<string>(),
      ...(project.settings.permissions ? { permissions: project.settings.permissions } : {}),
    }
    // ТЗ-АРХ-2 (P0-1): сессионные и хабовые инструменты — ОДНИМ вызовом buildSchemasForTurn.
    // ARCH7 §4.2 (7.6): сессионная часть ядра — общий список с снимком схем R29.
    const sessionTools: ToolDef[] = sessionSchemaTools(ctx.hasUnresolvedRecovery)
    // S21, Д16: методики ПРОЕКТА (живой A/B) применяются к набору инструментов
    // хода. tool-directory резолвит experimentAgentTools по ГЛОБАЛЬНОМУ
    // core.experiment() (env/пользователь хаба) — проектное переопределение
    // (рука B: settings.experiments) обязано добавлять/убирать run_script и
    // grep_files mode "ast" в СХЕМАХ хода, иначе effective-config сойдётся,
    // а инструмент у B так и не появится (A/A по составу запроса — то, чего
    // s20 не заметил). experimentAgentTools идемпотентен: без флагов возвращает
    // вход без изменений.
    const projectExperiments = project.settings.experiments
    // S21, Д16-бис: lazy-threshold/agent-compact-tools читаются каталогом — под методиками проекта.
    let exposed = withProjectExperiments(projectExperiments, () => this.deps.listTools(policy.context.compactToolSchemas, project.settings.toolServers))
    if (projectExperiments) {
      const has = (name: string) => projectExperiments.exclusive ? projectExperiments.list.includes(name) : projectExperiments.list.includes(name) || readExperiment(name as Parameters<typeof readExperiment>[0])
      exposed = experimentAgentTools(exposed, { scriptTools: has("script-tools"), structuralGrep: has("structural-grep") })
    }
    return new ToolCatalog().buildSchemasForTurn([...sessionTools, ...exposed], ctx)
  }

  /** Контекст видимости для рантайм-проверки вызовов (та же матрица, что у схем). */
  private toolVisibilityContext(project: AgentProject, policy: TurnPolicy, chat: AgentChat, scout: boolean): ToolVisibilityContext {
    return {
      poolMode: project.settings.poolMode,
      access: policy.access,
      hasUnresolvedRecovery: unresolvedToolActions(chat.id).length > 0,
      workerScoutAvailable: scout,
      allowedServers: project.settings.toolServers,
      codeIndexEnabled: true,
      requestExclusions: new Set(chat.requestExclusions ?? []),
      ...(project.settings.permissions ? { permissions: project.settings.permissions } : {}),
    }
  }

  // --- Контекст, предпросмотр и сжатие (SessionContextService) ------------

  liveEconomySummary(chatId: string, id: string) { return this.context.liveEconomySummary(chatId, id) }
  originalHistory(chatId: string) { return this.context.originalHistory(chatId) }
  cancelEconomy(chatId: string) { this.context.cancelEconomy(chatId) }
  compactContext(chatId: string, signal: AbortSignal, resetPins = false, focus?: string) { return this.context.compactContext(chatId, signal, resetPins, focus) }
  prepareSummary(chatId: string, text: string, attachments: AgentAttachment[], planOverride: boolean | undefined, selection: RequestSelection | undefined, signal: AbortSignal, regenerateId?: string) {
    return this.context.prepareSummary(chatId, text, attachments, planOverride, selection, signal, regenerateId)
  }
  contextStatus(chatId: string) { return this.runs.get(chatId)?.liveContext }
  prepareRequest(chatId: string, text: string, attachments: AgentAttachment[], planOverride?: boolean, metricsOnly = false) { return this.context.prepareRequest(chatId, text, attachments, planOverride, metricsOnly) }
  validateRequest(chatId: string, text: string, attachments: AgentAttachment[], planOverride: boolean | undefined, selection: RequestSelection, previewOnly = false) {
    return this.context.validateRequest(chatId, text, attachments, planOverride, selection, previewOnly)
  }
  saveRequestExclusions(chatId: string, blocks: import("./request-preview").RequestBlock[], reset = false) { return this.context.saveRequestExclusions(chatId, blocks, reset) }
  serializeRequest(chatId: string, request: { messages: ChatMessage[]; tools: ToolDef[]; maxOutputTokens?: number }) { return this.context.serializeRequest(chatId, request) }
  getRequestReview(chatId: string): RequestReview | null { return this.runs.get(chatId)?.waitingReview?.view ?? null }
  previewRequestReview(chatId: string, id: string, selection: RequestSelection) { return this.context.previewRequestReview(chatId, id, selection) }
  acceptRequestReview(chatId: string, id: string, selection: RequestSelection) { return this.context.acceptRequestReview(chatId, id, selection) }

  /** История чата → сообщения LLM (request-builder.ts). */
  private buildMessages(chat: AgentChat, project: AgentProject, policy: TurnPolicy, canDelegate = false, textParts?: Map<number, RequestTextPart[]>, precomputedTools?: ToolDef[]): ChatMessage[] {
    const tools = precomputedTools ?? this.toolsForTurn(project, policy, chat.id)
    // Каталог отложенных групп — под методиками проекта, как и сам набор (lazy-threshold, X18 lazy-code-index).
    const catalog = withProjectExperiments(project.settings.experiments, () => this.deps.toolCatalog?.(project.settings.toolServers) ?? undefined)
    return buildAgentMessages(chat, project, policy, canDelegate, textParts, tools, catalog)
  }

  getLiveRequestMetrics(chatId: string): RequestMetrics | null {
    const run = this.runs.get(chatId)
    return run && !run.finished && run.requestMetrics ? { ...run.requestMetrics } : null
  }

  estimateContext(chatId: string): ReturnType<typeof estimateChatContext> {
    return estimateChatContext(
      chatId,
      (project, policy) => this.toolsForTurn(project, policy, chatId),
      (chat, project, policy, canDelegate, textParts, precomputedTools) => this.buildMessages(chat, project, policy, canDelegate, textParts as Map<number, RequestTextPart[]> | undefined, precomputedTools),
    )
  }

  // --- Ядро хода -----------------------------------------------------------

  /** Запуск единого конвейера хода. TurnConfig строится РОВНО один раз (INIT). */
  private async loop(run: ActiveRun, project: AgentProject): Promise<void> {
    const engine = new TurnStepEngine(this.enginePort, run, project, chat => buildTurnConfig(chat, project, readUserSettings(), {
      runId: run.runId,
      turnKind: run.turnKind ?? "user",
      claimId: run.claimId ?? run.runId,
      warmupCodeIndex: this.options.warmupCodeIndex !== false,
      hubMaxIterations: this.deps.hubMaxIterations?.(),
      workerScoutAvailable: this.workerScoutAvailable(project),
      restrictToPublished: !!run.prepared || (chat.requestExclusions?.length ?? 0) > 0,
    }))
    await engine.execute()
  }

  private buildEnginePort(): TurnEnginePort {
    const transport = this.transport
    const currentRepo = () => this.repo
    return {
      deps: this.deps,
      // Репозиторий читается при каждом обращении (тестовые двойники подменяют его после конструктора).
      get repo() { return currentRepo() },
      chatBudgets: this.chatBudgets,
      emit: (run, event, final) => this.emit(run, event, final),
      finish: (run, outcome) => this.finishRun(run, outcome),
      toolsForTurn: (project, policy, chatId) => this.toolsForTurn(project, policy, chatId),
      toolVisibilityContext: (project, policy, chat, scout) => this.toolVisibilityContext(project, policy, chat, scout),
      buildMessages: (chat, project, policy, canDelegate, textParts, tools) => this.buildMessages(chat, project, policy, canDelegate, textParts, tools),
      workerScoutAvailable: project => this.workerScoutAvailable(project),
      waitForToolIo: chatId => this.waitForToolIo(chatId),
      trackToolIo: (chatId, promise) => this.trackToolIo(chatId, promise),
      ensureGoalSpec: (chat, projectId, policy) => this.ensureGoalSpec(chat, projectId, policy),
      meteredCompletion: (run, client, options, auxiliary) => meteredCompletion(transport, run, client, options, auxiliary),
      compactionClient: (run, client) => compactionClient(run, client),
      reviewRequest: (run, lease, messages, tools, effort) => reviewRequest(transport, run, lease, messages, tools, effort),
      prepareEconomy: (...args) => this.context.prepareEconomy(...args),
      superviseCheckpoint: (run, subject, userGoal, records, lastText) => this.superviseCheckpoint(run, subject, userGoal, records, lastText),
      askQuestion: (run, chat, callId, question, options) => this.askQuestion(run, chat, callId, question, options),
      askConfirm: (run, chat, call, argsJson, taskId) => this.askConfirm(run, chat, call, argsJson, taskId),
      describeImagesViaVisionPool: (run, images, poolMode, used) => describeImagesViaVisionPool(this.auxiliaryDeps(), run, images, poolMode, used),
      applyTaskTool: (run, chat, name, args) => applyTaskToolLocal({ name, args, commit: () => this.repo.commitTurnRuntimeSync(chat), emitTasks: tasks => this.emit(run, { type: "tasks", tasks }) }, chat),
    }
  }

  /** Зависимости служебных запросов (надзиратель, vision) — общий допуск транспорта. */
  private auxiliaryDeps() {
    return {
      acquire: (pool: Parameters<AgentDeps["acquire"]>[0], tokens: number, forced?: string | null, opts?: Parameters<AgentDeps["acquire"]>[3]) => this.deps.acquire(pool, tokens, forced, opts),
      emit: (auxRun: ActiveRun, event: AgentEvent) => this.emit(auxRun, event),
      auxiliaryCompletion: (auxRun: ActiveRun, lease: EndpointLease, options: CompleteOptions) => reviewedAuxiliaryCompletion(this.transport, auxRun, lease, options),
      logger: this.deps.host.logger,
    }
  }

  /** ТЗ-АРХ-3 (§3.2.2): контрольная точка Надзирателя — core/supervisor-review.ts. */
  private superviseCheckpoint(run: ActiveRun, subject: string, userGoal: string, records: ToolCallRecord[], lastText: string) {
    return runSupervisorReview(this.auxiliaryDeps(), run, subject, userGoal, records, lastText)
  }

  /** Приостановка хода до ответа на ask_user (статус awaiting-confirm переживает рестарт). */
  private askQuestion(run: ActiveRun, chat: AgentChat, callId: string, question: string, options: string[]): Promise<string> {
    chat.messages.push({ role: "question-request", callId, question, options, at: Date.now() })
    chat.runStatus = "awaiting-confirm"
    this.repo.commitTurnRuntimeSync(chat)
    this.emit(run, { type: "question-request", callId, question, options })
    return new Promise(resolve => {
      run.waitingQuestion = {
        callId,
        resolve: answer => {
          chat.messages.push({ role: "question-answer", callId, answer, at: Date.now() })
          chat.runStatus = "running"
          this.repo.commitTurnRuntimeSync(chat)
          resolve(answer)
        },
      }
    })
  }

  /** ТЗ-АРХ-3 (§3.2.2): подтверждение опасного инструмента — core/confirm-flow.ts. */
  private askConfirm(run: ActiveRun, chat: AgentChat, call: ToolCall, argsJson: string, taskId: string): Promise<{ approved: boolean; alwaysAllow?: boolean }> {
    return runConfirmFlow({ host: this.deps.host, commit: () => this.repo.commitTurnRuntimeSync(chat), emit: event => this.emit(run, event) }, run, chat, call, argsJson, taskId)
  }

  /** ТЗ V39-01: GoalSpec — по последнему НАСТОЯЩЕМУ сообщению пользователя, один раз. */
  private ensureGoalSpec(chat: AgentChat, projectId: string, policy: TurnPolicy): GoalSpec {
    const idx = lastRealStoredUserIndex(chat.messages)
    const msg = idx >= 0 ? chat.messages[idx] : undefined
    const user = msg?.role === "user" ? msg : undefined
    const at = user?.at ?? 0
    const current = goalOf(chat).spec
    if (current && current.sourceMessageAt === at && current.projectId === projectId) return current
    const spec = deriveGoalSpec({ text: user?.text ?? "", projectId, at, readOnlyTask: policy.access.readOnly, explicitKind: user?.goalKind })
    updateGoal(chat, { type: "SPEC_DERIVED", spec })
    return spec
  }

  /** COMMIT_TURN — core/turn-commit.ts (идемпотентно). */
  private finishRun(run: ActiveRun, outcome: TurnCommitOutcome): void {
    commitTurn(this.commitPort, run, outcome)
  }

  // --- Межходовое продолжение (ContinuationScheduler + GoalLifecycleFSM) ---

  /** Пинок простаивающего чата в режиме «Добиваться окончания». */
  maybePersistKick(chatId: string, opts?: { afterError?: boolean }): boolean {
    return this.scheduler.kick(chatId, opts)
  }

  /** Стартовый пинок после включения галочки «Добиваться окончания». */
  async maybeKickAfterPersistEnable(chatId: string): Promise<boolean> {
    return this.scheduler.kick(chatId)
  }

  /**
   * ТЗ-АРХ-2 (§3.3.4, B-06) / ТЗ-АРХ-3 (§3.1.3): АТОМАРНАЯ отправка сообщения
   * для POST /message в ОДНОЙ синхронной секции ChatRepository; неудачный
   * startTurn откатывает сообщение (сиротских сообщений нет).
   */
  async submitUserMessage(chatId: string, input: {
    text?: string
    attachments?: AgentAttachment[]
    /** ARCH6 §4.1: переключатели режима из запроса (ось окончания и доступа). */
    mode?: Partial<Pick<ModeSelection, "completion" | "access">>
    rerun?: boolean
    requestId?: string
    prepared?: { messages: ChatMessage[]; tools: ToolDef[]; revision?: string; maxOutputTokens?: number; reviewEachStep?: boolean }
    /** ТЗ V39-01: явное намерение пользователя/режим задачи. */
    goalKind?: GoalSpec["kind"]
  }): Promise<{ started: true; chat: AgentChat } | { error: string; status: 409 | 500 | 404 }> {
    const outcome = this.repo.withSection(chatId, io => {
      const before = io.get()
      if (!before) return { error: "чат не найден", status: 404 as const }
      if (this.isStartCancelled(chatId, input.requestId)) return { error: "ход отменён до запуска", status: 409 as const }
      if (this.isRunning(chatId)) return { error: "ход уже идёт — дождитесь завершения или остановите", status: 409 as const }
      const snapshot = structuredClone(before)
      // ARCH6 §4.1: переключатели запроса → хранимые флаги (политика владеет форматом хранения).
      const patch: StoredModeFlags & { requestIds?: string[] } = { ...storedModeDelta(before, input.mode ?? {}) }
      // Новое настоящее сообщение — новая цель: межходовое состояние прежней цели сбрасывается.
      const goalBefore = goalOf(before)
      const goalReset = goalBefore.phase.status !== "idle" || goalBefore.phase.kicks > 0 || !!goalBefore.resolution
      if (input.rerun && input.requestId) patch.requestIds = [...(before.requestIds ?? []), input.requestId].slice(-64)
      if (!input.rerun || Object.keys(patch).length || goalReset) {
        if (!io.mutate("user", chat => {
          Object.assign(chat, patch)
          if (goalReset) updateGoal(chat, { type: "USER_MESSAGE", clearDecision: false })
          if (input.rerun) return
          if (input.requestId && chat.requestIds?.includes(input.requestId)) return
          if (input.requestId) chat.requestIds = [...(chat.requestIds ?? []), input.requestId].slice(-64)
          chat.messages.push({ role: "user", text: input.text ?? "", attachments: input.attachments, ...(input.goalKind ? { goalKind: input.goalKind } : {}), at: Date.now() })
          updateGoal(chat, { type: "USER_MESSAGE", clearDecision: true })
          if (chat.title === "Новый чат" && (input.text ?? "").trim()) chat.title = titleFromText(input.text ?? "")
        })) return { error: "чат не найден", status: 404 as const }
      }
      const rollback = () => io.mutate("system", chat => {
        for (const key of Object.keys(chat) as (keyof AgentChat)[]) if (!(key in snapshot)) delete chat[key]
        Object.assign(chat, snapshot)
      }, { touchUpdatedAt: false, emitAfterCommit: false })
      try {
        if (!this.startTurn(chatId, { requestId: input.requestId, prepared: input.prepared })) {
          rollback()
          return { error: "Ход уже запущен или отменён", status: 409 as const }
        }
      } catch (err) {
        rollback()
        return { error: err instanceof Error ? err.message : String(err), status: 500 as const }
      }
      const chat = io.get()
      if (!chat) return { error: "чат не найден", status: 404 as const }
      return { started: true as const, chat }
    })
    return outcome ?? { error: "чат не найден", status: 404 as const }
  }
}

// ---------------------------------------------------------------------------
// Синглтон с ленивым связыванием (как getHubManager): активные ходы переживают HMR.
// ---------------------------------------------------------------------------

const GLOBAL_KEY = "__mcpHubAgentSession__"
/* Версия кода сервиса: HMR в dev держит экземпляр СТАРОГО класса; несовпадение —
 * пересоздаём экземпляр. ARCH5: ядро хода перенесено в TurnStepEngine.
 * ARCH6 этап 1: порты хода принимают TurnPolicy вместо флагов режима.
 * ARCH6 этап 2: цель — одна запись chat.goal, единая машина reduceGoal. */
const SESSION_VERSION = 43

export function resetAgentSessionAfterRestore(): void {
  const state = globalThis as Record<string, unknown>
  ;(state[GLOBAL_KEY] as AgentSessionService | undefined)?.dispose()
  delete state[GLOBAL_KEY]
  delete state[`${GLOBAL_KEY}version`]
}

export function getAgentSession(deps: () => AgentDeps): AgentSessionService {
  const g = globalThis as Record<string, unknown>
  const versionKey = `${GLOBAL_KEY}version`
  if (!g[GLOBAL_KEY] || g[versionKey] !== SESSION_VERSION) {
    ;(g[GLOBAL_KEY] as AgentSessionService | undefined)?.dispose()
    g[GLOBAL_KEY] = new AgentSessionService(deps())
    g[versionKey] = SESSION_VERSION
  }
  return g[GLOBAL_KEY] as AgentSessionService
}

