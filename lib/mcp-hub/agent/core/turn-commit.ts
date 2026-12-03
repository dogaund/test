import { completionSpecOf } from "./policy/build"
import { modeOf, storedModePatch } from "./policy/mode"
import type { ActiveRun, AgentEvent } from "../session-types"
import type { AgentMessage, ToolCallRecord } from "../types"
import type { TurnEndReason } from "../turn-budget"
import type { ChatRepository } from "./chat-repository"
import type { GoalDecision } from "./goal-decision"
import { formatGoalReport } from "./goal/texts"
import { reduceGoal, updateGoal, type GoalEffect, type TurnFinishedFacts } from "./goal/machine"
import { goalOf, setGoal } from "./goal/record"
import { interTurnProgressRecords } from "./goal/predicates"
import { getChat } from "../store"
import { economyHash } from "../token-economy-store"
import { recoverToolActions } from "../tool-action-journal"
import { cacheDeadlines } from "../context-request-clock"
import { isRateLimitError, isTransientPersistError, rateLimitWaitMs, scrubModelArtifacts, terminalPersistOutcome } from "../session-utils"

/**
 * ARCH5 §3.3.2: фаза COMMIT_TURN — атомарный ChatRepository + emit goal/done.
 *
 * Межходовой переход цели вычисляет ЕДИНСТВЕННЫЙ reduceGoal (core/goal/machine);
 * здесь — только сбор фактов и
 * исполнение эффектов. Исход хода (turnOutcome) и статус сохранения
 * (commitStatus) строго разделены на уровне эффекта COMMIT_GOAL_STATE:
 * "committed" — только после подтверждённой записи на диск (ТЗ V39-07).
 */

export interface TurnCommitOutcome {
  text: string
  thinking?: string
  records?: ToolCallRecord[]
  /** ТЗ-АРХ-1 (§3.9): обязательные терминальный исход и признак хода-плана (policy.completion.planTurn). */
  planTurn: boolean
  stopped?: boolean
  error?: unknown
  /** Финал цели принят (Zero-Probe / «yes») — автопродолжение не нужно. */
  accepted?: boolean
  /** ТЗ V39-01: решение по цели, по которому принят финал. */
  goalDecision?: GoalDecision
  /** «provider/model» эндпоинта, давшего финальный ответ. */
  model?: string
  endReason: TurnEndReason
}

export interface TurnCommitPort {
  readonly repo: ChatRepository
  readonly logger: { warn: (message: string) => void }
  emit(run: ActiveRun, event: AgentEvent, final?: boolean): void
  /** Эффект SCHEDULE: чат ждёт продолжения — в индекс планировщика. */
  schedule(chatId: string): void
  /** Живые вызовы инструментов чата («зомби-I/O» после мгновенного стопа). */
  inFlightToolIo(chatId: string): ReadonlySet<Promise<unknown>> | undefined
  evictSnapshots(taskId: string): void
  /** Снять ход с реестра активных. */
  release(run: ActiveRun): void
}

function errorText(error: unknown): string | undefined {
  return error instanceof Error ? error.message : error ? String(error) : undefined
}

function turnFacts(outcome: TurnCommitOutcome, continueAcrossTurns: boolean, actions: TurnFinishedFacts["actions"], cacheTtlRemainingMs?: number): TurnFinishedFacts {
  // ТЗ-АРХ-2 (B-08a): межходовой прогресс — только реальные правки/шаги.
  const progressRecords = interTurnProgressRecords(outcome.records ?? [], outcome.planTurn === true)
  return {
    continueAcrossTurns,
    planTurn: outcome.planTurn === true,
    stopped: outcome.stopped === true,
    failed: !!outcome.error,
    errorMessage: errorText(outcome.error),
    transient: isTransientPersistError(outcome.error),
    rateLimit: isRateLimitError(outcome.error),
    rateLimitWaitMs: rateLimitWaitMs(outcome.error),
    terminalReason: !outcome.stopped ? terminalPersistOutcome(outcome) : undefined,
    endReason: outcome.endReason,
    accepted: outcome.accepted === true,
    model: outcome.model,
    realProgress: progressRecords.length > 0,
    progressKey: economyHash(progressRecords.map(r => ({ name: r.name, args: r.args, result: r.result }))),
    actions,
    ...(cacheTtlRemainingMs !== undefined ? { cacheTtlRemainingMs } : {}),
  }
}

/** Заморозка незакрытых шагов трекера (спиннеры не крутятся вечно). */
function freezeTasks(chat: NonNullable<ReturnType<typeof getChat>>, outcome: TurnCommitOutcome): boolean {
  if (!chat.tasks?.length) return false
  const reason = outcome.error
    ? `ход завершился ошибкой: ${errorText(outcome.error)}`
    : outcome.stopped ? "ход остановлен" : "ход завершён без отметки о выполнении"
  let changed = false
  for (const t of chat.tasks) {
    if (t.status === "in-progress") {
      t.status = "stalled"
      t.durationMs = t.startedAt != null ? Date.now() - t.startedAt : 0
      t.stalledReason = reason
      changed = true
    } else if (t.status === "todo") {
      t.status = "stalled"
      t.stalledReason = "шаг не начат"
      changed = true
    }
  }
  return changed
}

/** Сообщение-итог хода в ленту (ошибка / план / ответ ассистента). */
function pushTurnMessage(port: TurnCommitPort, run: ActiveRun, chat: NonNullable<ReturnType<typeof getChat>>, outcome: TurnCommitOutcome): void {
  if (outcome.error && chat.turnCheckpoint) {
    // c17 (D-01): аварийный ход сохраняет протокол, когда он целостен.
    chat.messages.push({ role: "assistant", text: chat.turnCheckpoint.text, toolCalls: chat.turnCheckpoint.records, protocolMessages: !outcome.stopped ? run.captureProtocol?.() : undefined, tokenUsage: run.usageMeter.snapshot(), at: Date.now() })
  }
  delete chat.turnCheckpoint
  if (outcome.error) {
    chat.messages.push({ role: "system-note", text: `ход завершился ошибкой: ${(errorText(outcome.error) ?? "").slice(0, 300)}`, at: Date.now() })
  } else if (outcome.planTurn) {
    chat.messages.push({ role: "plan", text: outcome.text, tokenUsage: run.usageMeter.snapshot(), at: Date.now() })
    // План выдан — режим плана снимается пользовательским патчем ПОСЛЕ записи хода.
    port.repo.patchUserControlsSync(run.chatId, storedModePatch({ access: "normal" }))
  } else {
    // Подделку служебного суффикса «[выполнено инструментов: N]» вырезаем.
    const msg: AgentMessage = {
      role: "assistant",
      text: scrubModelArtifacts(outcome.text),
      thinking: outcome.thinking || undefined,
      protocolMessages: !outcome.stopped ? run.captureProtocol?.() : undefined,
      toolCalls: outcome.records?.length ? outcome.records : undefined,
      stopped: outcome.stopped || undefined,
      model: outcome.model,
      turnDurationMs: Date.now() - run.startedAt,
      tokenUsage: run.usageMeter.snapshot(),
      endReason: outcome.endReason ?? (outcome.stopped ? undefined : "final"),
      at: Date.now(),
    }
    chat.messages.push(msg)
  }
}

/** COMMIT_TURN: идемпотентно (stopTurn мог уже финализировать ход). */
export function commitTurn(port: TurnCommitPort, run: ActiveRun, outcome: TurnCommitOutcome): void {
  if (run.finished) return
  run.finished = true
  for (const budget of run.contextBudgets?.values() ?? []) budget.flush()
  run.waitingReview?.resolve(null)
  run.waitingReview = undefined
  let commitError: unknown
  let goalDecision: GoalDecision | undefined = outcome.goalDecision
  if (!goalDecision && !outcome.error && !outcome.planTurn && !outcome.stopped && run.goalEvaluator) {
    try { goalDecision = run.goalEvaluator(outcome.text, outcome.records ?? []) } catch (err) { port.logger.warn(`Решение по цели не вычислено: ${String(err)}`) }
  }
  const effects: GoalEffect[] = []
  try {
    const chat = getChat(run.chatId)
    if (chat) {
      const now = Date.now()
      // Ходовая часть цели (spec) — из живого чата хода (ensureGoalSpec пишет туда).
      const liveSpec = run.liveChat ? goalOf(run.liveChat).spec : undefined
      if (liveSpec) setGoal(chat, { ...goalOf(chat), spec: liveSpec })
      // ТЗ V39-01: сессия, диск и UI видят ОДИН и тот же GoalDecision.
      if (goalDecision) updateGoal(chat, { type: "DECIDED", decision: goalDecision }, now)
      // ТЗ V39-07: claim фиксируется вместе с коммитом хода (идемпотентность).
      if (run.claimId) updateGoal(chat, { type: "TURN_CLAIMED", claimId: run.claimId }, now)
      if (run.ledger) chat.usageLedger = run.ledger.state
      outcome.records ??= chat.turnCheckpoint?.records
      pushTurnMessage(port, run, chat, outcome)
      if (freezeTasks(chat, outcome)) port.emit(run, { type: "tasks", tasks: chat.tasks ?? [] }, true)
      // COMMIT_GOAL_STATE: межходовой переход — ЕДИНСТВЕННЫЙ reducer.
      if (outcome.accepted && goalDecision) updateGoal(chat, { type: "GOAL_ACCEPTED", decision: goalDecision }, now)
      const prev = goalOf(chat)
      const continueAcrossTurns = completionSpecOf(modeOf(chat)).continueAcrossTurns
      // ARCH7 §3.3 (7.6, X8): остаток TTL кэша провайдера — потолок паузы автопродолжения.
      const deadline = run.config?.runtime.experiments.ttlContinuation ? cacheDeadlines.get(run.chatId) : undefined
      const ttlRemaining = deadline !== undefined ? Math.max(0, deadline - now) : undefined
      const finished = (actions: TurnFinishedFacts["actions"]) => reduceGoal({ record: prev }, { type: "TURN_FINISHED", facts: turnFacts(outcome, continueAcrossTurns, actions, ttlRemaining) }, { now })
      let result = finished("ok")
      if (result.changed && result.record.phase.status !== "done") {
        // c16 (P1-4): журнал действий хода сверяется только когда цель ждёт продолжения.
        let actions: TurnFinishedFacts["actions"] = "ok"
        try { actions = recoverToolActions(run.chatId, run.runId).some(action => action.status !== "completed") ? "unresolved" : "ok" } catch { actions = "unavailable" }
        if (actions !== "ok") result = finished(actions)
      }
      if (result.changed) setGoal(chat, result.record)
      effects.push(...result.effects)
      chat.runStatus = "idle"
      delete chat.activeRunId
      for (const effect of effects) {
        if (effect.type === "SCHEDULE") port.schedule(run.chatId)
        else if (effect.type === "NOTE") port.emit(run, { type: "note", text: effect.text }, true)
      }
      // ТЗ-АРХ-1 (Столп 5): continuation законно пишется ходом ('live').
      port.repo.commitTurnRuntimeSync(chat, { continuationSource: "live" })
    }
  } catch (err) {
    commitError = err
    port.emit(run, { type: "error", message: `Не удалось сохранить ход: ${err instanceof Error ? err.message : String(err)}` }, true)
  }
  if (goalDecision && !commitError) {
    port.emit(run, { type: "goal", goalId: goalDecision.goalId, kind: goalDecision.kind, status: goalDecision.status, reasons: goalDecision.reasons, report: formatGoalReport(goalDecision) }, true)
  }
  const turnOutcome = outcome.error ? "error" as const : outcome.stopped ? "stopped" as const : "completed" as const
  if (!commitError) {
    port.emit(run, { type: "done", status: "idle", stopped: outcome.stopped, turnOutcome, commitStatus: "committed", ...(goalDecision ? { goalStatus: goalDecision.status } : {}) }, true)
  } else {
    // P1-06 / V39-07: durable-коммита не было — клиент видит commitStatus:"failed".
    port.emit(run, { type: "done", status: "idle", turnOutcome, commitStatus: "failed", persistence: "failed", commitError: commitError instanceof Error ? commitError.message : String(commitError) }, true)
  }
  // c16 (P1-6): снапшоты держим до фактического завершения «зомби-I/O».
  const inFlight = port.inFlightToolIo(run.chatId)
  const taskId = `agent_${run.chatId}`
  if (inFlight?.size) Promise.all([...inFlight]).catch(() => {}).finally(() => port.evictSnapshots(taskId))
  else port.evictSnapshots(taskId)
  port.release(run)
}
