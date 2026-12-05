import type { TurnPolicy } from "./policy/build"
import type { CompleteOptions, WorkerLLMClient } from "../../delegate/llm-client"
import type { ChatMessage, ToolDef, WorkerCompletion, ToolCall } from "../../protocol"
import type { AgentChat, AgentProject, ToolCallRecord } from "../types"
import type { ActiveRun, AgentDeps, AgentEvent, EndpointLease } from "../session-types"
import type { ChatRepository } from "./chat-repository"
import type { ContextBudget } from "../context-budget"
import type { RequestTextPart } from "../request-preview"
import type { TurnConfig } from "./turn-config"
import type { GoalSpec } from "./goal-spec"
import type { TurnCommitOutcome } from "./turn-commit"
import { ToolCatalog, type ToolVisibilityContext } from "./tool-catalog"
import { enabledExperimentsForProject, withProjectExperiments } from "./policy/settings-snapshot"
import { methodActivationEvent } from "./method-activations"
import { TurnTranscript, lastRealStoredUserIndex } from "./transcript"
import { TurnState } from "./turn-state"
import { SupervisorController, rollbackVetoedTask } from "./supervisor-controller"
import { isDoneReply } from "./goal/predicates"
import { newGoalTurn, type GoalTurnState } from "./goal/machine"
import { goalOf } from "./goal/record"
import { decideGoal, type GoalDecision } from "./goal-decision"
import { hashFileSync } from "./effect-receipts"
import { UsageLedger, emptyLedgerState } from "./usage-ledger"
import { isMetaRecord } from "./records"
import { hasUnappliedEditInReply } from "./goal/texts"
import { hasBrowserTools, isBrowserNavigateTool, isConsoleTool, isScreenshotTool, isWebWrite, WEB_FILE_RE, consoleResultHasErrors } from "./web-gates"
import { newLoopGuardState, type LoopGuardState } from "../loop-guard"
import { applyRequestEdits, requestBlocks } from "../request-preview"
import { applyRequestExclusions, identifyRequestBlocks } from "../request-exclusions"
import { restoreContextViewAsync, archiveContextAsync, saveContextViewAsync } from "../context-archive"
import { applyManualCompaction } from "../manual-compaction"
import { applyTurnPhaseCheckpoint } from "../phase-checkpoint"
import { budgetForProvider, ContextBudget as ContextBudgetClass } from "../context-budget"
import { resolvedPricing } from "../../delegate/pricing"
import { codeIndexFor } from "../../code-index/service"
import { CODE_INDEX_TOOL_NAMES } from "../../native-tools"
import { schemaDeniedByRules } from "../../pipeline/permissions"
import { DELEGATE_TOOL_ALIASES } from "../delegation-context"
import { unresolvedToolActions, recoverToolActions } from "../tool-action-journal"
import { appendMessage, getChat } from "../store"
import { protocolHistory } from "../protocol-history"
import { releaseRecallPins } from "../context-recall"
import type { ToolGuardState } from "./tool-guards"
import {
  hasWriteTool,
  NO_WRITE_WARNING,
  recoveryContext,
  recordHasFileEdit,
} from "../session-utils"

/**
 * ARCH5 §3.3.2: фаза INIT ядра хода TurnStepEngine — проверки пулов/vision,
 * аренда, адаптивный файрвол ROUTER, транскрипт, цель (GoalSpec один раз),
 * решение по цели, журнал расходов цели. Возвращает TurnScope — ЕДИНЫЙ
 * владелец долгоживущего состояния хода — либо null, если ход уже завершён.
 */

/** Сервисы сессии, нужные ядру хода (реализует AgentSessionService). */
export interface TurnEnginePort {
  readonly deps: AgentDeps
  readonly repo: ChatRepository
  readonly chatBudgets: Map<string, Map<string, ContextBudget>>
  emit(run: ActiveRun, event: AgentEvent, final?: boolean): void
  finish(run: ActiveRun, outcome: TurnCommitOutcome): void
  toolsForTurn(project: AgentProject, policy: TurnPolicy, chatId?: string): ToolDef[]
  toolVisibilityContext(project: AgentProject, policy: TurnPolicy, chat: AgentChat, scout: boolean): ToolVisibilityContext
  buildMessages(chat: AgentChat, project: AgentProject, policy: TurnPolicy, canDelegate?: boolean, textParts?: Map<number, RequestTextPart[]>, precomputedTools?: ToolDef[]): ChatMessage[]
  workerScoutAvailable(project: AgentProject): boolean
  waitForToolIo(chatId: string): Promise<{ settled: boolean }>
  trackToolIo(chatId: string, promise: Promise<unknown>): void
  ensureGoalSpec(chat: AgentChat, projectId: string, policy: TurnPolicy): GoalSpec
  meteredCompletion(run: ActiveRun, client: WorkerLLMClient, options: CompleteOptions, auxiliary?: boolean): Promise<WorkerCompletion>
  compactionClient(run: ActiveRun, client: WorkerLLMClient): WorkerLLMClient
  reviewRequest(run: ActiveRun, lease: EndpointLease, messages: ChatMessage[], tools: ToolDef[], effort?: string | number): Promise<{ messages: ChatMessage[]; tools: ToolDef[]; maxOutputTokens: number } | null>
  prepareEconomy: import("../session-context").SessionContextService["prepareEconomy"]
  superviseCheckpoint(run: ActiveRun, subject: string, userGoal: string, records: ToolCallRecord[], lastText: string): Promise<{ verdict: "accept" | "veto" | "unavailable"; claim?: string; model?: string }>
  askQuestion(run: ActiveRun, chat: AgentChat, callId: string, question: string, options: string[]): Promise<string>
  askConfirm(run: ActiveRun, chat: AgentChat, call: ToolCall, argsJson: string, taskId: string): Promise<{ approved: boolean; alwaysAllow?: boolean }>
  describeImagesViaVisionPool(run: ActiveRun, images: Array<{ data: string; mimeType?: string }>, poolMode: "worker" | "router", used: number): Promise<{ text: string; delegationsUsed: number; model?: string }>
  applyTaskTool(run: ActiveRun, chat: AgentChat, name: "tasks__set" | "tasks__advance", args: Record<string, unknown>): { ok: boolean; text: string }
}

/** Долгоживущее состояние хода (поля прежних локальных переменных loop()). */
export interface TurnScope {
  run: ActiveRun
  project: AgentProject
  config: TurnConfig
  chat: AgentChat
  poolRole: "worker" | "router"
  supervised: boolean
  supervisor: SupervisorController
  tools: ToolDef[]
  toolDescByName: Map<string, string | undefined>
  turnCatalog: ToolCatalog
  turnVisibility: ToolVisibilityContext
  taskId: string
  canDelegate: boolean
  turnSystemMessage?: ChatMessage
  messages: ChatMessage[]
  transcript: TurnTranscript
  estimateTokens: () => number
  forcedModel: string | null
  requireVision: boolean
  turn: TurnState
  routerDirectTokens: number
  routerDirectCalls: number
  counters: { switches: number; rateWaits: number; consecToolFails: number; emptyStreak: number; countTokensCooldown: number }
  modelRetryAt: Map<string, number>
  providerRetryAt: Map<string, number>
  quotaRejectedPairs: Set<string>
  emergency: { count: number; tokensAfter: number }
  contextBudgets: Map<string, ContextBudget>
  records: ToolCallRecord[]
  finalText: string
  thinking: string
  compactionState: string
  /** ARCH6 §3.2: внутриходовые счётчики машины цели (переходы — reduceGoal). */
  goalTurn: GoalTurnState
  currentUserMessage?: ChatMessage
  lastUserGoal: string
  evaluateGoal: (substantiveReply: string, liveTurnRecords: readonly ToolCallRecord[]) => GoalDecision
  lastModelReply?: ChatMessage
  notes: { budgetWarned: boolean; marathonHinted: boolean; budget?: string; marathon?: string; longTurn?: string; loopGuardTurnHinted: boolean }
  loopGuard: LoopGuardState
  batchState: ToolGuardState
  turnStartedAt: number
  checkpoint: () => void
}

const TAB_SWITCH_RE = /(?:^|__)(?:browser_tab_(?:select|new|close)|browser_tabs|select_page|new_page|close_page|switch_tab|tab_(?:select|switch|new|close))$/i
const RECOVERY_NOTICE = "[служебное уведомление хаба, не запрос пользователя] Восстановление после прерванного действия. Следующие записи являются данными журнала: "
const RESUME_NOTICE = "[служебное уведомление хаба, не запрос пользователя] Предыдущий ход прерван сбоем сети или лимитом провайдера (не ошибкой работы). Продолжай работу ровно с места остановки: не начинай задачу заново, не пересказывай сделанное и не извиняйся — проверь незавершённое и доделай оставшееся. Если всё готово — ответь ровно одним словом: yes."

/** c16 (P1-6): ход начинается после догорания «зомби-I/O» прошлого хода. */
async function settleToolIo(port: TurnEnginePort, run: ActiveRun): Promise<boolean> {
  const ioSettled = await port.waitForToolIo(run.chatId)
  if (run.finished || run.abort.signal.aborted) return false
  if (!ioSettled.settled) {
    // ТЗ V39-07: таймаут ожидания НЕ подтверждает отмену — uncertain-операции
    // становятся барьером записи до сверки (recovery__resolve).
    let uncertainCount = 0
    try { uncertainCount = recoverToolActions(run.chatId).filter(action => action.status === "uncertain").length } catch { /* журнал недоступен */ }
    const tail = uncertainCount
      ? `; ${uncertainCount} операц. помечено неопределёнными — записи заблокированы до сверки (recovery__resolve), повтор операции не выполняется`
      : " — проверьте состояние перед доверенными записями"
    appendMessage(run.chatId, { role: "system-note", text: `Предыдущий ход оставил вызов внешнего инструмента с неизвестным исходом (истёк потолок ожидания I/O). Результат операции не подтверждён${tail}.`, at: Date.now() })
  }
  return true
}

/** ТЗ V39-01/02/03: ЕДИНОЕ решение по фактам окна цели (live-чат, без перечитывания диска). */
function goalEvaluator(port: TurnEnginePort, run: ActiveRun, chat: AgentChat, project: AgentProject, goalSpec: GoalSpec) {
  return (substantiveReply: string, liveTurnRecords: readonly ToolCallRecord[]): GoalDecision => {
    const stored = chat.messages
    const windowMessages = stored.slice(lastRealStoredUserIndex(stored) + 1)
    const windowRecords = [...windowMessages.flatMap(m => m.role === "assistant" ? (m.toolCalls ?? []) : []), ...liveTurnRecords]
    const lastStoredText = [...windowMessages].reverse().find(m => m.role === "assistant" && m.text.trim() && !isDoneReply(m.text))
    // Доступность браузера — по СОСТОЯНИЮ ИСПОЛНЕНИЯ (подключённые серверы).
    const execTools = port.deps.executionTools?.(project.settings.toolServers) ?? port.deps.listTools(false, project.settings.toolServers)
    return decideGoal({
      spec: goalSpec,
      records: windowRecords,
      substantiveReply: substantiveReply.trim() ? substantiveReply : (lastStoredText?.role === "assistant" ? lastStoredText.text : ""),
      openTasks: (chat.tasks ?? []).filter(t => t.status !== "done").length,
      unresolvedActions: unresolvedToolActions(run.chatId).length,
      hasUnappliedEditInReply,
      diskSha: hashFileSync,
      isWriteAttempt: (name, args) => recordHasFileEdit({ name, args, result: "", isError: false }),
      isWebWriteAttempt: (name, args) => isWebWrite(name, args),
      web: {
        projectRoot: project.dir,
        previewUrls: [project.settings.browserUrl, chat.browserUrl].filter((u): u is string => typeof u === "string" && u.trim().length > 0),
        browserAvailable: hasBrowserTools(execTools),
        consoleAvailable: execTools.some(t => isConsoleTool(t.name)),
        screenshotAvailable: execTools.some(t => isScreenshotTool(t.name)),
        isNavigate: name => isBrowserNavigateTool(name),
        isConsole: name => isConsoleTool(name),
        isScreenshot: name => isScreenshotTool(name),
        isTabSwitch: name => TAB_SWITCH_RE.test(name),
        consoleResultHasErrors,
        isWebPath: absPath => WEB_FILE_RE.test(absPath.replace(/\\/g, "/")),
      },
    })
  }
}

/** Фатальная остановка INIT: ошибка в ленту + финал хода. */
function fatal(port: TurnEnginePort, run: ActiveRun, message: string, error = new Error(message)): null {
  port.emit(run, { type: "error", message })
  port.finish(run, { text: "", error, planTurn: run.planTurn === true, endReason: "fatal-error" })
  return null
}

/** S21, Д16: имена включённых методик из флагов снимка (для effective-config). */
function enabledExperimentNames(flags: { loopGuard: boolean; exploreScout: boolean; phaseCheckpoint: boolean; deltaRead: boolean; lazyTools: boolean; maskBatches: boolean; ttlContinuation: boolean; repoMapState: boolean; phaseEffort: boolean; scriptTools: boolean; structuralGrep: boolean; lazyCodeIndex: boolean; relevanceRetrieval: boolean; cheapModelSummary: boolean }): string[] {
  const names: string[] = []
  if (flags.loopGuard) names.push("loop-guard")
  if (flags.exploreScout) names.push("explore-scout")
  if (flags.phaseCheckpoint) names.push("phase-checkpoint")
  if (flags.deltaRead) names.push("delta-read")
  if (flags.lazyTools) names.push("lazy-tools")
  if (flags.maskBatches) names.push("mask-batches")
  if (flags.ttlContinuation) names.push("ttl-continuation")
  if (flags.repoMapState) names.push("repo-map-state")
  if (flags.phaseEffort) names.push("phase-effort")
  // X4/X10: инструменты руки B добавляет session.ts по тем же флагам проекта; без них стенд видел config-invalid.
  if (flags.scriptTools) names.push("script-tools")
  if (flags.structuralGrep) names.push("structural-grep")
  if (flags.lazyCodeIndex) names.push("lazy-code-index")
  // X13–X14: методики сборки контекста (ContextSpec хода).
  if (flags.relevanceRetrieval) names.push("relevance-retrieval")
  if (flags.cheapModelSummary) names.push("cheap-summary")
  return names
}

/** S21, Д16: имена хуков проекта (для effective-config; подпись — стадия и matcher). */
function projectHookNames(project: AgentProject): string[] {
  const hooks = project.settings?.hooks
  if (!hooks) return []
  const names: string[] = []
  for (const stage of ["PreToolUse", "PostToolUse", "PostToolBatch", "SessionStart"] as const) {
    for (const entry of hooks[stage] ?? []) names.push(`${stage}(${entry.matcher})`)
  }
  return names
}

/** c14 (V4-1): адаптивный файрвол прямых чтений ROUTER по отношению цен ρ. */
function adaptRouterFirewall(port: TurnEnginePort, scope: TurnScope, lease: EndpointLease): void {
  const rt = scope.config.runtime
  if (!rt.routerReadFirewall || rt.routerBudgetCustomized || scope.project.settings.poolMode !== "router") return
  // undefined — экономика неизвестна (без адаптации); null — воркеров нет (расширение).
  const workerEcon = port.deps.workerEconomics?.()
  let routerPrice = 0
  let priced = true
  try { routerPrice = lease.client.provider.freeTokens ? 0 : resolvedPricing(lease.client.provider).inputPer1M } catch { priced = false }
  if (workerEcon === null) {
    const widened = Math.min(28000, Math.floor(.15 * lease.contextTokens))
    if (widened > scope.routerDirectTokens) {
      scope.routerDirectTokens = widened
      scope.routerDirectCalls = Math.max(scope.routerDirectCalls, 14)
      port.emit(scope.run, { type: "note", text: `файрвол ROUTER расширен до ${scope.routerDirectTokens} токенов/${scope.routerDirectCalls} вызовов: в пуле нет пригодных воркеров для делегирования` })
    }
  } else if (workerEcon && priced && routerPrice > 0 && workerEcon.cheapestInputPer1M >= 0) {
    const rho = routerPrice / Math.max(0.05, workerEcon.cheapestInputPer1M)
    if (rho > 20) {
      scope.routerDirectTokens = Math.min(scope.routerDirectTokens, 5000)
      scope.routerDirectCalls = Math.min(scope.routerDirectCalls, 4)
      port.emit(scope.run, { type: "note", text: `файрвол ROUTER ужесточён до ${scope.routerDirectTokens} токенов/${scope.routerDirectCalls} вызовов: прямые чтения дороже делегирования в ${Math.round(rho)}×` })
    }
  }
}

/** INIT: собирает TurnScope. null — ход завершён (стоп/фатальная ошибка).
 *  TurnConfig строится здесь РОВНО один раз — по чату, прочитанному после
 *  догорания I/O прошлого хода. */
export async function initTurn(port: TurnEnginePort, run: ActiveRun, project: AgentProject, buildConfig: (chat: AgentChat) => TurnConfig): Promise<TurnScope | null> {
  if (run.finished || run.abort.signal.aborted) return null
  if (!(await settleToolIo(port, run))) return null
  const chat = getChat(run.chatId)
  if (!chat) throw new Error(`чат не найден: ${run.chatId}`)
  const config = buildConfig(chat)
  // Живой объект чата хода — общий для цикла и emit (заметки пишутся сюда же).
  run.liveChat = chat
  run.config = config
  // ARCH6 §4.2: режим хода — ТОЛЬКО политика (живой тумблер продолжения стартует из неё).
  const policy = config.policy
  run.liveContinuation = policy.completion.continueAcrossTurns
  run.planTurn = policy.completion.planTurn
  const settings = project.settings
  const profile = policy.context
  // ТЗ-АРХ-3 (P0-5): в supervisor работу ведёт ВОРКЕР; роль меняет только TurnState.
  const poolRole: "worker" | "router" = settings.poolMode === "supervisor" ? "worker" : settings.poolMode
  // Поэтапная сборка: поля сверх затравки заполняются ниже до первого чтения (замыкания
  // контроллера вызываются позже). Сужение — переменной, а не литерала под приведением.
  const seed: Pick<TurnScope, "run" | "project" | "config" | "chat" | "poolRole" | "supervised"> = { run, project, config, chat, poolRole, supervised: settings.poolMode === "supervisor" }
  const scope = seed as TurnScope
  scope.supervisor = new SupervisorController({
    note: text => port.emit(run, { type: "note", text }),
    endpoint: (providerId, model) => port.emit(run, { type: "endpoint", providerId, model }),
    canTakeOver: () => scope.turn.poolRole !== "router",
    acquireRouter: () => {
      const taken = port.deps.acquire("router", scope.estimateTokens(), null, { requireVision: scope.requireVision, requireTools: scope.tools.length > 0 })
      if (taken) scope.turn.switchLease(taken, "router")
      return taken
    },
    review: (subject, since, finalText) => port.superviseCheckpoint(run, subject, scope.lastUserGoal, since, finalText),
    rollbackTask: closed => {
      const rollback = rollbackVetoedTask(chat.tasks ?? [], closed)
      if (rollback.rolled) { chat.tasks = rollback.tasks; port.repo.commitTurnRuntimeSync(chat) }
    },
    // c14 (дефект 4): вето дописывается в УЖЕ лежащий tool-результат tasks__advance.
    amendVetoedToolResult: (callId, closed, claim) => {
      const vetoNote = `Надзиратель проверил задачу «${closed}» и отклонил: ${claim}\nИсправь замечания по-настоящему (вызывай инструменты) и продолжай работу.`
      const lastTool = scope.messages.at(-1)
      if (lastTool?.role === "tool" && lastTool.toolCallId === callId) {
        lastTool.content = `${lastTool.content}\n\n[ВЕТО НАДЗИРАТЕЛЯ — задача НЕ принята] ${vetoNote}`
        lastTool.economyError = true
      }
      const lastRecord = scope.records.at(-1)
      if (lastRecord && lastRecord.callId === callId) lastRecord.result = `${lastRecord.result}\n[ВЕТО НАДЗИРАТЕЛЯ] ${claim}`
    },
    finalReviewEligible: records => records.some(r => !r.isError && !isMetaRecord(r.name, r.args)),
  })
  scope.tools = run.prepared?.tools ?? port.toolsForTurn(project, policy, chat.id)
  scope.turnCatalog = new ToolCatalog()
  scope.turnVisibility = port.toolVisibilityContext(project, policy, chat, config.toolAccessPlan.workerScoutAvailable)
  scope.taskId = `agent_${run.chatId}`
  port.emit(run, { type: "turn-start", chatId: run.chatId, at: Date.now(), kind: run.turnKind ?? "user", claimId: run.claimId })
  // S21, Д16: манипуляционная проверка доставки руки A/B — эффективная
  // конфигурация хода в его начале. Стенд (bench/hub-agent.mjs) кладёт её в
  // metrics.effectiveConfig, а arch7-live-ab.mjs сверяет с конфигом руки:
  // расхождение → failureClass:"config"; совпадение рук A и B → отказ до
  // старта («руки не различаются»). В s20 этого события не было, и 11
  // экспериментов молча прошли как A/A.
  // Состав поля experiments: только методики, доставляемые КОНТЕКСТОМ ХОДА
  // (ExperimentFlags: цикл, маски, TTL, lazy-tools, repo-map, scout,
  // checkpoint, phase-effort) — глобальные (bash-filter, agent-compact-tools,
  // lazy-threshold, patch-syntax-check) читаются вне хода
  // (tool-directory/hub-builtin-tools/bash-tool) и в сверке руки не участвуют:
  // стенду важно, что ХОД получил свою конфигурацию, а не что глобальный
  // каталог хаба где-то совпал. Стенд сверяет только пересечение списков.
  port.emit(run, {
    type: "effective-config",
    experiments: enabledExperimentNames(config.runtime.experiments),
    // R16: хранимый флаг не читаем — режим берём из ПОЛИТИКИ хода
    // (policy.context), в терминах оси «economy | quality». Это и есть
    // манипуляционная проверка X12: рука доставлена ⇔ контекст совпал.
    contextMode: policy.mode.context ?? null,
    // S21, Д3-бис: ось completion тоже в манипуляционной проверке — без
    // persistMode у чата ttl-continuation не измеряется вовсе (авто-
    // продолжений нет), стенд обязан увидеть это расхождение сразу.
    continueAcrossTurns: policy.completion.continueAcrossTurns === true,
    reasoningEffort: chat.reasoningEffort ?? null,
    maxIterations: config.runtime.maxIterations ?? null,
    hooks: projectHookNames(project),
    experimentsAll: enabledExperimentsForProject(project.settings.experiments),
    // X18 (живой A/B code-index-off, 2026-12-05): инструменты кодового индекса, доступные
    // ходу — индекс включён в настройках хаба и имя не запрещено правилами проекта
    // (запрет голым именем убирает инструмент из схем и исполнения, ToolCatalog).
    codeIndexTools: config.runtime.codeIndex?.enabled === false ? [] : [...CODE_INDEX_TOOL_NAMES].filter(name => !schemaDeniedByRules(project.settings.permissions, name)).sort(),
  })
  // Манипуляционная проверка срабатывания (method-activation): X2 — сторонние схемы отложены
  // порогом lazy-threshold, X18 — схемы кодового индекса отложены за search_tools.
  const deferrals = withProjectExperiments(project.settings.experiments, () => port.deps.toolDeferrals?.(project.settings.toolServers))
  if (deferrals?.thresholdDeferred) port.emit(run, methodActivationEvent("lazy-threshold", `сторонние схемы ${deferrals.thirdPartyTokens} ток. > порога — за search_tools`))
  if (deferrals?.codeIndexDeferred && scope.tools.some(t => t.name === "search_tools") && !scope.tools.some(t => CODE_INDEX_TOOL_NAMES.has(t.name))) {
    port.emit(run, methodActivationEvent("lazy-code-index", `${deferrals.codeIndexDeferred} схем индекса отложены`))
  }
  if (!policy.access.readOnly && !hasWriteTool(scope.tools)) port.emit(run, { type: "note", text: NO_WRITE_WARNING })
  scope.canDelegate = scope.tools.some(t => DELEGATE_TOOL_ALIASES.has(t.name))
  const textParts = new Map<number, RequestTextPart[]>()
  let baseMessages = run.prepared?.messages ?? port.buildMessages(chat, project, policy, scope.canDelegate, textParts, scope.tools)
  // ТЗ-c22 (E-04b): Phase Checkpoint на границе НАСТОЯЩЕГО хода пользователя (профиль E).
  let phaseCheckpointApplied = false
  if (profile.phaseCheckpoint && !run.prepared) {
    const rebuilt = await applyTurnPhaseCheckpoint({
      chat, run, project, poolRole,
      messages: baseMessages,
      windowTokens: port.deps.previewModel?.(poolRole, chat.model)?.contextTokens ?? 0,
      newUserMessage: !run.persistKicked && !run.resumeAfterError && !run.prepared
        && baseMessages.at(-1)?.role === "user" && !baseMessages.at(-1)?.economyAutoKick,
      codeIndexFor: dir => codeIndexFor(dir, () => config.runtime.codeIndex),
      archive: message => archiveContextAsync(run.chatId, message),
      saveView: view => saveContextViewAsync(run.chatId, view, { automatic: true }),
      commit: () => port.repo.commitTurnRuntimeSync(chat),
      observe: (counter, value) => run.usageMeter.observeEconomyCounter(counter, value),
      emit: text => port.emit(run, { type: "note", text }),
    })
    if (rebuilt) { baseMessages = rebuilt; phaseCheckpointApplied = true }
  }
  // Правка 5 ревью c4: системный промпт фиксируется на СТАРТЕ хода (кэш префикса).
  scope.turnSystemMessage = baseMessages[0]?.role === "system" ? baseMessages[0] : undefined
  const selected = run.prepared || !config.toolAccessPlan.requestExclusions.length
    ? { messages: baseMessages, tools: scope.tools }
    : applyRequestEdits(baseMessages, scope.tools, applyRequestExclusions(identifyRequestBlocks(requestBlocks(baseMessages, scope.tools, baseMessages.length - 1, textParts)), [...config.toolAccessPlan.requestExclusions]), [])
  scope.tools = selected.tools
  scope.toolDescByName = new Map(scope.tools.map(t => [t.name, t.description]))
  const messages = await restoreContextViewAsync(run.chatId, applyManualCompaction(chat, selected.messages, profile.automaticViews), profile.automaticViews)
  scope.messages = messages
  // c17 (D-01) / ТЗ-АРХ-1 (A-01): граница «рендер истории ↔ ход» — линия замещения.
  scope.transcript = TurnTranscript.begin(messages, run.runId)
  const pendingActions = unresolvedToolActions(run.chatId)
  if (pendingActions.length) messages.push({ role: "user", economyAutoKick: true, content: RECOVERY_NOTICE + recoveryContext(run.chatId) + "\nСам проверь фактический результат инструментами чтения, затем вызови recovery__resolve со ссылкой на результат проверки. Успешно выполненное действие не повторяй. Если доказательств нет, исследуй состояние дальше. Не объявляй задачу завершённой до проверки." })
  // c16 (P0-1): ретрай после transient-сбоя — эфемерное указание без PERSIST_KICK.
  if (run.resumeAfterError && !pendingActions.length) messages.push({ role: "user", economyAutoKick: true, content: RESUME_NOTICE })
  const initialModel = port.deps.previewModel?.(poolRole, chat.model)
  const initialBudget = initialModel
    ? port.chatBudgets.get(run.chatId)?.get(`${initialModel.client.provider.id}/${initialModel.client.provider.model}`) ?? budgetForProvider(initialModel.client.provider, initialModel.contextTokens, initialModel.maxOutputTokens)
    : undefined
  scope.estimateTokens = () => initialBudget
    ? initialBudget.estimate(messages, scope.tools)
    : new ContextBudgetClass({ maxContextTokens: Number.MAX_SAFE_INTEGER, maxOutputTokens: 0, vision: "none", toolCalling: "native" }).estimate(messages, scope.tools)
  scope.forcedModel = chat.model ?? null
  const forcedModel = scope.forcedModel
  // Картинки требуют vision-модели — проверяем ДО аренды.
  const needsVision = messages.some(m => m.role === "user" && (m.images?.length ?? 0) > 0)
  if (needsVision && forcedModel) {
    const cap = port.deps.modelVision?.(poolRole, forcedModel) ?? null
    if (cap === "none") {
      port.emit(run, { type: "error", message: `модель ${forcedModel} не умеет смотреть картинки. Уберите вложение, Выберите модель с поддержкой картинок или переключитесь на auto.` })
      port.finish(run, { text: "", error: new Error("no-vision"), planTurn: policy.completion.planTurn, endReason: "fatal-error" })
      return null
    }
    if (cap === "weak") port.emit(run, { type: "note", text: `модель ${forcedModel} распознаёт картинки ненадёжно — ответ по изображению может быть неточным` })
  }
  scope.requireVision = needsVision && !forcedModel
  if (port.deps.poolsEnabled?.() === false) {
    return fatal(port, run, "все пулы выключены — работать некому. Включите пул «LLM воркеры» (или ROUTER) в панели LLM-воркеры и повторите запрос.")
  }
  const modePoolMessage = port.deps.poolDisabledMessage?.(poolRole) ?? null
  if (modePoolMessage) return fatal(port, run, modePoolMessage)
  // c16 (P1-5): при стагнации исключаются ВСЕ модели серии (stagnantModels).
  const previousReply = [...chat.messages].reverse().find(m => m.role === "assistant" && m.model)
  // ARCH6 §3.1: серия — из фазы записи цели (у idle/done серии нет).
  const goalPhase = goalOf(chat).phase
  const inSeries = goalPhase.status !== "idle" && goalPhase.status !== "done"
  const stagnant = inSeries ? goalPhase.stagnant ?? 0 : 0
  const switchAt = policy.completion.limits.stagnantSwitchThreshold
  const stagnantSeries = stagnant >= switchAt
    ? [...new Set([...(inSeries ? goalPhase.stagnantModels ?? [] : []), ...(previousReply?.role === "assistant" && previousReply.model ? [previousReply.model] : [])])]
    : []
  const previousModel = !forcedModel && !stagnantSeries.length && stagnant >= switchAt && previousReply?.role === "assistant" ? previousReply.model : undefined
  const acquireOpts = { requireVision: scope.requireVision, requireTools: scope.tools.length > 0 }
  const acquireLease = () => {
    let l = port.deps.acquire(poolRole, scope.estimateTokens(), forcedModel, { ...acquireOpts, exclude: stagnantSeries.length ? stagnantSeries : previousModel })
    if (!l && profile.undersizedLeaseFallback) l = port.deps.acquire(poolRole, 0, forcedModel, acquireOpts)
    return l
  }
  let lease = acquireLease()
  // S21 Д87 (живая очередь dahl 2026-12-04): при пине модели (стенд A/B)
  // удержание provider-busy (429 model_concurrency, backoff 2с→5 мин на все
  // ключи модели) давало acquire=null, и ход мгновенно падал «модель
  // недоступна: лимиты/breaker» — 141 из 150 прогонов X0 сгорели как infra за
  // секунды, пока слот освобождался бы через ~10 с. Фейловера на соседнюю
  // модель при пине нет по построению, поэтому ждём освобождения пина в
  // пределах MCP_HUB_FORCED_MODEL_WAIT_MS (по умолчанию 0 — прежнее
  // поведение для живых чатов; стенд выставляет явно).
  if (!lease && forcedModel) {
    const waitMs = Number(process.env.MCP_HUB_FORCED_MODEL_WAIT_MS ?? 0)
    const deadline = Date.now() + (Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0)
    while (!lease && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 3_000))
      if (run.finished || run.abort.signal.aborted) return null
      lease = acquireLease()
    }
  }
  if (!lease) {
    const message = scope.requireVision
      ? "в пуле нет ни одной модели с поддержкой картинок: добавьте vision-модель или уберите вложение"
      : forcedModel
        ? `выбранная модель ${forcedModel} сейчас недоступна: лимиты/breaker или её нет в пуле`
        : "нет доступных LLM-эндпоинтов: проверьте пулы и ключи"
    return fatal(port, run, message)
  }
  port.emit(run, { type: "endpoint", providerId: lease.providerId, model: lease.model })
  // ТЗ-АРХ-3 (P0-5): ЕДИНЫЙ владелец аренды/роли хода.
  scope.turn = new TurnState(lease, poolRole, phaseCheckpointApplied || messages.some(m => m.economySummary || m.economyManual))
  scope.routerDirectTokens = config.runtime.routerDirectTokens
  scope.routerDirectCalls = config.runtime.routerDirectCalls
  adaptRouterFirewall(port, scope, lease)
  scope.counters = { switches: 0, rateWaits: 0, consecToolFails: 0, emptyStreak: 0, countTokensCooldown: 0 }
  scope.modelRetryAt = new Map()
  scope.providerRetryAt = new Map()
  scope.quotaRejectedPairs = new Set()
  scope.emergency = { count: 0, tokensAfter: 0 }
  const contextBudgets = run.contextBudgets ??= port.chatBudgets.get(run.chatId) ?? new Map<string, ContextBudget>()
  port.chatBudgets.set(run.chatId, contextBudgets)
  if (port.chatBudgets.size > 100) port.chatBudgets.delete(port.chatBudgets.keys().next().value!)
  scope.contextBudgets = contextBudgets
  scope.records = []
  scope.checkpoint = () => {
    if (run.finished) return
    chat.turnCheckpoint = { runId: run.runId, records: [...scope.records], text: run.partialText, tokenUsage: run.usageMeter.snapshot() }
    port.repo.commitTurnRuntimeSync(chat)
  }
  scope.thinking = ""
  scope.finalText = ""
  scope.compactionState = ""
  scope.goalTurn = newGoalTurn(!!run.persistKicked)
  // ТЗ-АРХ-1 (A-06): цель — последнее НАСТОЯЩЕЕ сообщение пользователя.
  scope.currentUserMessage = scope.transcript.getLastRealUserEntry()
  scope.lastUserGoal = scope.currentUserMessage?.content ?? ""
  // ТЗ V39-01: цель определяется ОДИН раз и хранится в чате.
  const goalSpec = port.ensureGoalSpec(chat, project.id, policy)
  scope.evaluateGoal = goalEvaluator(port, run, chat, project, goalSpec)
  run.goalEvaluator = scope.evaluateGoal
  // ТЗ V39-06: журнал расходов ЦЕЛИ — переживает ходы той же цели; лимиты — из TurnConfig.
  run.ledger = new UsageLedger(
    chat.usageLedger && chat.usageLedger.goalId === goalSpec.goalId ? chat.usageLedger : emptyLedgerState(goalSpec.goalId),
    () => config.limits,
  )
  chat.usageLedger = run.ledger.state
  // c17 (D-01) / ТЗ-АРХ-1 (A-01): протокол хода — по линии замещения транскрипта.
  if (!run.prepared && scope.currentUserMessage) {
    run.captureProtocol = () => {
      const integrity = scope.transcript.assertProtocolIntegrity()
      if (!integrity.ok) port.deps.host.logger.warn(`[transcript] protocol integrity before capture: ${integrity.problems.join("; ")}`)
      return protocolHistory(releaseRecallPins(scope.transcript.turnSlice()), scope.lastModelReply)
    }
  }
  scope.notes = { budgetWarned: false, marathonHinted: false, loopGuardTurnHinted: false }
  scope.loopGuard = newLoopGuardState()
  // ТЗ-АРХ-2 (§3.2): мутабельное состояние батча — ЕДИНЫЙ объект на весь ход.
  scope.batchState = {
    loopGuardStop: false,
    routerOutlineCallsUsed: 0,
    destructiveEscalation: null,
    pendingPhaseCheckpoint: null,
    recoveryRefusals: 0,
    visionDelegations: 0,
    skeletonIntercepted: new Set<string>(),
    skeletonGuardCache: new Map(),
    patchReadCredits: new Map(),
    editedFiles: new Set(),
    recallCounts: new Map(),
  }
  scope.turnStartedAt = Date.now()
  return scope
}
