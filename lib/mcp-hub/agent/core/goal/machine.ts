import type { TurnEndReason } from "../../turn-budget"
import type { ToolCallRecord } from "../../types"
import type { GoalDecision } from "../goal-decision"
import type { GoalSpec } from "../goal-spec"
import { isMetaRecord } from "../records"
import { GOAL_LIMITS, type GoalLimits } from "../policy/table"
import { isBareNegativeReply, isDoneReply } from "./predicates"
import { goalAccepted } from "./migrate"
import { IDLE_PHASE, goalOf, setGoal, type GoalHolder, type GoalPhase, type GoalPhaseStatus, type GoalRecord } from "./record"
import {
  ACTIONS_UNAVAILABLE_REASON, ACTIONS_UNRESOLVED_REASON, CRASH_RESUME_REASON, CRASH_VERIFY_REASON, HISTORY_EDITED_REASON,
  PLAN_BLOCK_REASON, STAGNANT_REASON, USER_CONTINUE_REASON, USER_STOP_REASON,
  failuresBlockReason, kickCapReason, looksIncompletePersistReply, stagnantBlockReason,
} from "./texts"

/**
 * ARCH6 §3.3: ЕДИНСТВЕННАЯ машина цели — одна функция reduceGoal над одним
 * состоянием {record (хранимая запись chat.goal), turn (счётчики хода)}.
 *
 * Заменяет два автомата ARCH5 — межходовой GoalLifecycleFSM
 * (goal-lifecycle-fsm.ts) и внутриходовой PersistFlowController
 * (persist-fsm.ts), — а также ручные мутации полей чата в goal-state.ts,
 * store.ts, session.ts и PATCH-роуте. Логика переходов перенесена
 * дословно; новое — только то, что состояние одно и переход один.
 *
 * Функция чистая: без диска, таймеров, настроек и часов (время — ctx.now).
 * Эффекты (заметка, индекс планировщика, пинок, старт хода) исполняют
 * оболочки: continuation-scheduler.ts, turn-commit.ts, turn-completion.ts.
 *
 *                     USER_MESSAGE ─► idle ◄─ TIMER (claimId)
 *   accepted ─► done          │  USER_STOP ─► stopped
 *   transient & failures < MAX ─► waiting_retry (без +1 к kicks)
 *   needs_work & persist & kicks/stagnant < MAX ─► waiting_continue (+1 к kicks при пинке)
 *   terminal / cap / plan ─► blocked (снимается только USER_RESOLVE)
 *
 * Инварианты (проверяются property-тестом tests/goal-machine.test.ts):
 *  G1 ретрай не увеличивает kicks; G2 из done/stopped — только по событию
 *  пользователя; G3 done только при приёмке; G4 kicks ≤ maxKicks;
 *  G5 без continueAcrossTurns пинка нет; G6 USER_RESOLVE(continue) обнуляет
 *  серию; G7 функция тотальна и детерминирована.
 */

export interface Clock { now(): number }
export const systemClock: Clock = { now: () => Date.now() }

/** Внутриходовые счётчики режима «Добиваться окончания» (на диск не пишутся). */
export interface GoalTurnState {
  /** Число проверок «всё ли сделано?» в этом ходе (ход от пинка стартует с 1). */
  persistProbes: number
  /** Ответов подряд без единого рабочего вызова. */
  persistProbesWithoutTools: number
  /** Индекс в записях хода для «работы с прошлой проверки». */
  persistProbeRecordIdx: number
  /** Дословных повторов одного ответа подряд. */
  samePersistReplies: number
  /** Нормализованный текст прошлого ответа. */
  lastPersistReply: string
  /** Последнее СОДЕРЖАТЕЛЬНОЕ сообщение модели хода («yes» его не заменяет). */
  lastSubstantiveReply: string
}

/** Факты завершённого хода — классифицированы вызывающим (ошибки/прогресс). */
export interface TurnFinishedFacts {
  continueAcrossTurns: boolean
  planTurn: boolean
  stopped: boolean
  failed: boolean
  errorMessage?: string
  transient: boolean
  rateLimit: boolean
  rateLimitWaitMs: number
  /** Терминальная причина (endReason / текст ошибки) — переводит в blocked. */
  terminalReason?: string
  endReason?: TurnEndReason
  /** Финал цели принят (Zero-Probe / «yes»). */
  accepted: boolean
  model?: string
  /** Межходовой прогресс: реальные правки / закрытые шаги. */
  realProgress: boolean
  progressKey: string
  /** Журнал действий: есть ли незавершённые действия хода. */
  actions: "ok" | "unresolved" | "unavailable"
  /**
   * ARCH7 §3.3 (этап 7.6, X8): остаток TTL кэша префикса провайдера, мс
   * (от начала последнего запроса). Задан — пауза автопродолжения его не
   * превышает; заведомо более долгая пауза (ожидание 429) оставляет кэш
   * холодным, и следующий ход сжимает контекст до запроса (cold-cache).
   */
  cacheTtlRemainingMs?: number
}

/** Запас до истечения TTL: продолжение стартует раньше, чем кэш остынет. */
const TTL_CONTINUATION_MARGIN_MS = 15_000

/** Факты для решения по текстовому ответу хода (внутриходовое событие). */
export interface FinalReplyGates {
  /** Реальная работа хода (hasRealWork). */
  realWork: boolean
  turnKicked: boolean
  turnHasRecords: boolean
  /** ЕДИНСТВЕННЫЙ источник разрешения на завершение (ТЗ V39-01). */
  goalDecision: GoalDecision
}

export type GoalEvent =
  /* межходовые */
  | { type: "TURN_FINISHED"; facts: TurnFinishedFacts }
  | { type: "KICK_REQUESTED"; afterError: boolean; continueAcrossTurns: boolean; planTurn: boolean; hasRealUserTask: boolean; lastRole?: string }
  | { type: "KICK_START_FAILED"; previousKicks: number }
  | { type: "USER_STOP"; continueAcrossTurns: boolean }
  | { type: "USER_RESOLVE"; decision: "continue" | "satisfied" }
  /** Новое настоящее сообщение (clearDecision) или перезапуск по той же истории. */
  | { type: "USER_MESSAGE"; clearDecision: boolean }
  /** Пользователь выключил «Добиваться окончания». */
  | { type: "CONTINUATION_DISABLED" }
  | { type: "HISTORY_EDITED"; continueAcrossTurns: boolean }
  | { type: "CRASH_RECOVERED"; continueAcrossTurns: boolean; uncertain: boolean }
  /* ходовые */
  | { type: "SPEC_DERIVED"; spec: GoalSpec }
  | { type: "DECIDED"; decision: GoalDecision }
  | { type: "GOAL_ACCEPTED"; decision: GoalDecision }
  | { type: "TURN_CLAIMED"; claimId: string }
  /* внутриходовые */
  | { type: "TURN_STARTED"; kicked: boolean }
  | { type: "FINAL_REPLY"; text: string; gates: FinalReplyGates; records: readonly ToolCallRecord[] }
  | { type: "ESCALATED" }

export type GoalEffect =
  /** Чат ждёт продолжения — поставить в индекс планировщика. */
  | { type: "SCHEDULE" }
  | { type: "NOTE"; text: string }
  /** Обычный пинок: видимое сообщение PERSIST_KICK (+ подсказка стагнации). */
  | { type: "APPEND_KICK"; stagnantHint: boolean }
  | { type: "START_TURN"; kind: "auto-continue" | "transient-retry" }
  /** Компенсация неудачного старта пинка: снять сиротское сообщение. */
  | { type: "DROP_ORPHAN_KICK" }

/** Действие по текстовому ответу хода (исполняет turn-completion.ts). */
export type FinalReplyAction =
  | { kind: "zero-probe-accept"; goalStatus: "verified" | "partial" }
  | { kind: "done-accept"; bareConfirm: boolean; goalStatus: "verified" | "partial"; webUnverified?: boolean }
  | { kind: "goal-blocked"; goalStatus: "blocked" | "needs_approval"; reasons: string[] }
  | { kind: "cap-stop" }
  | { kind: "escalate"; looped: boolean; escalateReason: string }
  | { kind: "rebuke" }
  | { kind: "bare-negative" }
  | { kind: "probe" }

export interface GoalState {
  readonly record: GoalRecord
  readonly turn?: GoalTurnState
}

export interface GoalTransition {
  record: GoalRecord
  turn?: GoalTurnState
  effects: GoalEffect[]
  /** Только для FINAL_REPLY. */
  action?: FinalReplyAction
  /** Хранимая запись изменилась и должна быть записана. */
  changed: boolean
}

export interface GoalContext {
  now: number
  limits?: GoalLimits
}

const isWaiting = (status: GoalPhaseStatus) => status === "waiting_retry" || status === "waiting_continue"

/** Экспоненциальная пауза ретрая: 429 растёт по failures, стагнация — по stagnant. */
export function continuationDelay(failures: number, stagnant: number, isRateLimit: boolean, rateLimitWaitMs: number): number {
  if (isRateLimit) return Math.max(rateLimitWaitMs, 5000 * 2 ** Math.min(failures, 6))
  return Math.min(300000, 5000 * 2 ** Math.min(Math.max(failures, stagnant), 6))
}

/** Новый счётчик хода: ход от авто-пинка стартует с 1 (сам пинок — уже проверка). */
export function newGoalTurn(kicked: boolean): GoalTurnState {
  return { persistProbes: kicked ? 1 : 0, persistProbesWithoutTools: 0, persistProbeRecordIdx: 0, samePersistReplies: 0, lastPersistReply: "", lastSubstantiveReply: "" }
}

/** Короткое подтверждение — ответ на пробу (не содержательный) ТОЛЬКО после хотя бы одной пробы хода. */
export function isProbeAnswer(turn: GoalTurnState, text: string): boolean {
  return turn.persistProbes > 0 && isDoneReply(text)
}

/* ------------------------------------------------------------------------- *
 * Межходовые переходы (фаза записи).
 * ------------------------------------------------------------------------- */

type PhaseResult = { phase: GoalPhase; effects: GoalEffect[]; changed: boolean }
const same = (phase: GoalPhase): PhaseResult => ({ phase, effects: [], changed: false })

function onTurnFinished(prev: GoalPhase, f: TurnFinishedFacts, now: number, L: GoalLimits): PhaseResult {
  if (f.accepted) return { phase: { status: "done", kicks: prev.kicks }, effects: [], changed: true }
  // c16 (P1-5.3): план продолжается после transient-сбоя или таймаута хода.
  if (!f.continueAcrossTurns || prev.status === "done" || (f.planTurn && !f.transient && f.endReason !== "timeout")) return same(prev)
  const failures = f.failed ? (prev.failures ?? 0) + 1 : 0
  // ТЗ-АРХ-2 (B-08a): межходовой прогресс — только реальные правки/шаги.
  const madeProgress = f.realProgress && f.progressKey !== prev.progressKey
  const stagnant = f.failed ? (prev.stagnant ?? 0) : madeProgress ? 0 : (prev.stagnant ?? 0) + 1
  const backoff = continuationDelay(failures, stagnant, f.rateLimit, f.rateLimitWaitMs)
  // ARCH7 §3.3 (X8): обычное продолжение — в пределах TTL кэша (429 ждёт своё окно).
  const delay = f.cacheTtlRemainingMs !== undefined && !f.rateLimit && !f.failed
    ? Math.min(backoff, Math.max(1000, f.cacheTtlRemainingMs - TTL_CONTINUATION_MARGIN_MS))
    : backoff
  // c16 (P1-5.1): копим ВСЕ модели серии без продвижения (нет пинг-понга A ↔ B).
  const stagnantModels = madeProgress || f.failed ? [] : [...new Set([...(prev.stagnantModels ?? []), ...(f.model ? [f.model] : [])])]
  const terminal = !f.stopped ? f.terminalReason : undefined
  let status: GoalPhaseStatus = f.stopped ? "stopped" : f.transient ? "waiting_retry" : "waiting_continue"
  let reason = stagnant >= L.stagnantSwitchThreshold ? STAGNANT_REASON : f.errorMessage ?? (f.failed ? "Сбой хода" : "Продолжение незавершённой задачи")
  if (terminal) { status = "blocked"; reason = terminal }
  else if (!f.stopped && f.failed && failures >= L.maxConsecutiveFailures) { status = "blocked"; reason = failuresBlockReason(failures) }
  else if (!f.stopped && stagnant >= L.maxStagnantKicks) { status = "blocked"; reason = stagnantBlockReason(stagnant) }
  else if (!f.stopped && !f.failed && prev.kicks >= L.maxKicks && isWaiting(status)) { status = "blocked"; reason = kickCapReason(L.maxKicks, "проверьте чат и при необходимости разрешите продолжение.") }
  // c16 (P1-4): неизвестный исход действия — waiting остаётся, причина иная.
  if (isWaiting(status) && !f.stopped && f.actions === "unresolved") reason = ACTIONS_UNRESOLVED_REASON
  if (isWaiting(status) && f.actions === "unavailable") reason = ACTIONS_UNAVAILABLE_REASON
  const phase: GoalPhase = {
    status, reason, nextAt: now + delay, failures, stagnant, progressKey: f.progressKey, stagnantModels,
    resumeAfterError: f.transient, budgetStops: f.endReason === "budget" ? (prev.budgetStops ?? 0) + 1 : 0, kicks: prev.kicks,
  }
  const effects: GoalEffect[] = []
  if (isWaiting(status) || status === "blocked") effects.push({ type: "SCHEDULE" })
  if (status === "blocked") effects.push({ type: "NOTE", text: `автопродолжение остановлено: ${reason}` })
  return { phase, effects, changed: true }
}

function onKickRequested(prev: GoalPhase, e: Extract<GoalEvent, { type: "KICK_REQUESTED" }>, now: number, L: GoalLimits): PhaseResult {
  if (!e.continueAcrossTurns || prev.status === "done" || prev.status === "blocked" || prev.status === "stopped") return same(prev)
  // ТЗ-АРХ-4-АУДИТ (P1-05): read-only ретрай transient-сбоя разрешён и в плане;
  // обычный пинок в плане — честный blocked, а не вечное waiting без исполнителя.
  const planTransientResume = e.planTurn && e.afterError && prev.status === "waiting_retry"
  if (e.planTurn && !planTransientResume) {
    if (!isWaiting(prev.status)) return same(prev)
    return { phase: { ...prev, status: "blocked", reason: PLAN_BLOCK_REASON, resumeAfterError: false }, effects: [{ type: "SCHEDULE" }], changed: true }
  }
  // c16 (P0-2): пинать нечего без НАСТОЯЩЕЙ задачи пользователя.
  if (!e.hasRealUserTask) return same(prev)
  if (e.lastRole !== "assistant" && !(e.afterError && isWaiting(prev.status))) return same(prev)
  // Ретрай после transient-сбоя: без нового PERSIST_KICK и БЕЗ +1 к kicks (G1).
  if (e.afterError && prev.resumeAfterError === true && prev.status !== "idle") {
    return { phase: { ...prev, resumeAfterError: true }, effects: [{ type: "START_TURN", kind: "transient-retry" }], changed: true }
  }
  // c17 (D-03): потолок авто-пинков между настоящими сообщениями пользователя (G4).
  if (prev.kicks >= L.maxKicks) {
    const phase: GoalPhase = {
      status: "blocked", reason: kickCapReason(L.maxKicks), nextAt: now, failures: prev.failures ?? 0, stagnant: prev.stagnant ?? 0,
      progressKey: prev.progressKey, stagnantModels: prev.stagnantModels ?? [], resumeAfterError: false, budgetStops: prev.budgetStops ?? 0, kicks: prev.kicks,
    }
    return { phase, effects: [{ type: "SCHEDULE" }], changed: true }
  }
  const stagnantHint = (prev.stagnant ?? 0) >= L.stagnantSwitchThreshold
  return { phase: { ...prev, kicks: prev.kicks + 1 }, effects: [{ type: "APPEND_KICK", stagnantHint }, { type: "START_TURN", kind: "auto-continue" }], changed: true }
}

/* ------------------------------------------------------------------------- *
 * Внутриходовое решение по текстовому ответу (бывший PersistFlowController).
 * ------------------------------------------------------------------------- */

function onFinalReply(turn: GoalTurnState, e: Extract<GoalEvent, { type: "FINAL_REPLY" }>, L: GoalLimits): { turn: GoalTurnState; action: FinalReplyAction } {
  const c = { ...turn }
  const { text, gates, records } = e
  const done = isDoneReply(text)
  // ARCH5 §3.4 п.1: «готово»/«yes» — ответ на НАШУ пробу только когда проба уже была.
  if (!isProbeAnswer(c, text) && text.trim() && !isBareNegativeReply(text)) c.lastSubstantiveReply = text
  const decision = gates.goalDecision
  // «yes» без единого рабочего вызова в пинковом/рабочем ходе — не принимается даже как partial.
  const lazyKickYes = !gates.realWork && (gates.turnKicked || gates.turnHasRecords)
  // Неопределённость самой цели проба не снимает: при реальной работе и
  // единственной причине «цель неоднозначна» быстрый путь даёт partial.
  const onlyGoalUncertainty = decision.status === "partial" && decision.criteria.every(cr => cr.criterionId === "goal" || cr.status === "passed" || cr.status === "not_required")
  // Zero-Probe: быстрый путь ПО ТОМУ ЖЕ решению — лишний запрос не делаем.
  if (c.persistProbes === 0 && (decision.status === "verified" || (onlyGoalUncertainty && gates.realWork)) && !looksIncompletePersistReply(text)) {
    return { turn: c, action: { kind: "zero-probe-accept", goalStatus: decision.status === "verified" ? "verified" : "partial" } }
  }
  if (done && c.persistProbes > 0) {
    if (decision.status === "verified") {
      const bareConfirm = /^[\s"'`]*(?:yes|да|готово|done|готово[.!]*)[\s"'`]*[.!]?[\s"'`]*$/i.test(text) && text.trim().length <= 12
      return { turn: c, action: { kind: "done-accept", bareConfirm, goalStatus: "verified" } }
    }
    if (decision.status === "partial" && !lazyKickYes) {
      return { turn: c, action: { kind: "done-accept", bareConfirm: true, goalStatus: "partial", webUnverified: decision.web ? !decision.web.browserAvailable : undefined } }
    }
    if (decision.status === "blocked" || decision.status === "needs_approval") {
      return { turn: c, action: { kind: "goal-blocked", goalStatus: decision.status, reasons: decision.reasons } }
    }
  }
  // Проба №N: «работа с прошлой проверки» и серия дословных повторов.
  c.persistProbes++
  const workSinceProbe = records.slice(c.persistProbeRecordIdx).some(r => !r.isError && !isMetaRecord(r.name, r.args))
  c.persistProbeRecordIdx = records.length
  c.persistProbesWithoutTools = workSinceProbe ? 0 : c.persistProbesWithoutTools + 1
  const norm = text.trim().toLowerCase().replace(/\s+/g, " ")
  if (norm && norm === c.lastPersistReply) c.samePersistReplies++
  else { c.lastPersistReply = norm; c.samePersistReplies = 1 }
  // Зацикливание / уклонение: потолок бюджета — терминально; повтор — эскалация модели.
  if (c.samePersistReplies >= L.maxSameReplies || c.persistProbesWithoutTools >= L.maxProbesWithoutTools || c.persistProbes > L.maxProbesPerTurn) {
    if (c.persistProbes > L.maxProbesPerTurn) return { turn: c, action: { kind: "cap-stop" } }
    const looped = c.samePersistReplies >= L.maxSameReplies
    return {
      turn: c,
      action: {
        kind: "escalate",
        looped,
        escalateReason: looped
          ? `${c.samePersistReplies} одинаковых ответа подряд в режиме «Добиваться окончания» — модель зациклилась`
          : `${c.persistProbesWithoutTools} ответа подряд без единого рабочего вызова инструментов в режиме «Добиваться окончания» — модель уклоняется от работы`,
      },
    }
  }
  // Аудит c22 (P2-4): голое «нет» фильтруется ДО UI и finalText.
  if (isBareNegativeReply(text)) return { turn: c, action: { kind: "bare-negative" } }
  if (done) return { turn: c, action: { kind: "rebuke" } }
  return { turn: c, action: { kind: "probe" } }
}

/* ------------------------------------------------------------------------- *
 * Единый переход.
 * ------------------------------------------------------------------------- */

const withPhase = (record: GoalRecord, r: PhaseResult, turn?: GoalTurnState): GoalTransition =>
  ({ record: r.changed ? { ...record, phase: r.phase } : record, turn, effects: r.effects, changed: r.changed })
const unchanged = (state: GoalState): GoalTransition => ({ record: state.record, turn: state.turn, effects: [], changed: false })
const resetPhase = (status: "idle" | "done"): GoalPhase => ({ status, kicks: 0 })

/** ЕДИНСТВЕННЫЙ переход состояния цели (чистая функция, тотальная по событиям). */
export function reduceGoal(state: GoalState, event: GoalEvent, ctx: GoalContext): GoalTransition {
  const L = ctx.limits ?? GOAL_LIMITS
  const { record, turn } = state
  const phase = record.phase
  switch (event.type) {
    case "TURN_FINISHED":
      return withPhase(record, onTurnFinished(phase, event.facts, ctx.now, L), turn)
    case "KICK_REQUESTED":
      return withPhase(record, onKickRequested(phase, event, ctx.now, L), turn)
    case "KICK_START_FAILED":
      // P1-05: атомарный claim/start — неудачный старт компенсируется.
      return { record: { ...record, phase: { ...phase, kicks: event.previousKicks } }, turn, effects: [{ type: "DROP_ORPHAN_KICK" }], changed: true }
    case "USER_STOP":
      // Закрытая цель остаётся закрытой: стоп на простаивающем чате её не открывает (G2).
      if (!event.continueAcrossTurns || phase.status === "done") return unchanged(state)
      return { record: { ...record, phase: { status: "stopped", reason: USER_STOP_REASON, nextAt: 0, failures: 0, kicks: phase.kicks } }, turn, effects: [], changed: true }
    case "USER_RESOLVE": {
      if (phase.status !== "blocked") return unchanged(state)
      const resolution = { decision: event.decision, at: ctx.now }
      // «Считать завершённым» закрывает цель, НЕ делая решение verified.
      if (event.decision === "satisfied") return { record: { ...record, resolution, phase: { status: "done", kicks: phase.kicks } }, turn, effects: [], changed: true }
      // «Разрешить продолжение»: серия стартует с чистого листа (аудит c22 P0-5, G6).
      return {
        record: { ...record, resolution, phase: { status: "waiting_continue", reason: USER_CONTINUE_REASON, nextAt: ctx.now + 1000, failures: 0, stagnant: 0, stagnantModels: [], resumeAfterError: false, kicks: 0 } },
        turn, effects: [{ type: "SCHEDULE" }], changed: true,
      }
    }
    case "USER_MESSAGE": {
      // Новое сообщение — новая цель: межходовое состояние прежней цели сбрасывается.
      const { resolution, decision, ...rest } = record
      void resolution
      if (event.clearDecision) return { record: { ...rest, phase: resetPhase("idle") }, turn, effects: [], changed: true }
      // Перезапуск по той же истории: принятое решение остаётся принятым.
      return { record: { ...rest, ...(decision ? { decision } : {}), phase: resetPhase(goalAccepted(decision, undefined) ? "done" : "idle") }, turn, effects: [], changed: true }
    }
    case "CONTINUATION_DISABLED": {
      // Выключение режима сбрасывает межходовое состояние и отметку принятия.
      const { resolution, decision, ...rest } = record
      void resolution
      const next: GoalRecord = { ...rest, phase: { ...IDLE_PHASE } }
      if (decision) {
        const { acceptedAt, ...plain } = decision
        void acceptedAt
        next.decision = plain
      }
      return { record: next, turn, effects: [], changed: JSON.stringify(next) !== JSON.stringify(record) }
    }
    case "HISTORY_EDITED":
      // Запланированное продолжение не должно восстановить историю сразу после удаления.
      if (!event.continueAcrossTurns && (phase.status === "idle" || phase.status === "done")) return unchanged(state)
      return { record: { ...record, phase: { status: "stopped", reason: HISTORY_EDITED_REASON, nextAt: 0, failures: 0, kicks: phase.kicks } }, turn, effects: [], changed: true }
    case "CRASH_RECOVERED":
      if (!event.continueAcrossTurns || phase.status === "done" || phase.status === "stopped") return unchanged(state)
      return {
        record: { ...record, phase: { status: "waiting_continue", reason: event.uncertain ? CRASH_VERIFY_REASON : CRASH_RESUME_REASON, nextAt: ctx.now + 5000, failures: phase.failures ?? 0, kicks: phase.kicks } },
        turn, effects: [{ type: "SCHEDULE" }], changed: true,
      }
    case "SPEC_DERIVED": {
      // Новая цель: прежнее решение относится к старой формулировке.
      const { decision, ...rest } = record
      void decision
      return { record: { ...rest, spec: event.spec }, turn, effects: [], changed: true }
    }
    case "DECIDED":
      return { record: { ...record, decision: event.decision }, turn, effects: [], changed: true }
    case "GOAL_ACCEPTED":
      // G3: done — только по принятому решению.
      return { record: { ...record, decision: { ...event.decision, acceptedAt: ctx.now }, phase: { status: "done", kicks: phase.kicks } }, turn, effects: [], changed: true }
    case "TURN_CLAIMED":
      return { record: { ...record, lastClaim: event.claimId }, turn, effects: [], changed: true }
    case "TURN_STARTED":
      return { record, turn: newGoalTurn(event.kicked), effects: [], changed: false }
    case "FINAL_REPLY": {
      const out = onFinalReply(turn ?? newGoalTurn(false), event, L)
      return { record, turn: out.turn, action: out.action, effects: [], changed: false }
    }
    case "ESCALATED":
      // Счётчики повтора сбрасываются, бюджет проб — НЕТ (атрибут хода, c21-rev2 N1).
      return { record, turn: turn ? { ...turn, lastPersistReply: "", samePersistReplies: 0, persistProbesWithoutTools: 0 } : turn, effects: [], changed: false }
  }
}

/** Применить переход к записи (удобство оболочек). */
function applyGoal(record: GoalRecord, event: GoalEvent, now = Date.now()): GoalTransition {
  return reduceGoal({ record }, event, { now })
}

/** Применить переход к цели чата НА МЕСТЕ (оболочки: репозиторий, роуты, планировщик). */
export function updateGoal(holder: GoalHolder, event: GoalEvent, now = Date.now()): GoalTransition {
  const transition = applyGoal(goalOf(holder), event, now)
  if (transition.changed) setGoal(holder, transition.record)
  return transition
}

/**
 * ТЗ V39-07: идемпотентный claim запуска. Ключ стабилен для одного и того же
 * события (сообщение/requestId, срабатывание таймера продолжения).
 */
export function continuationClaimId(input: {
  kind: "user" | "auto-continue" | "transient-retry"
  requestId?: string
  messageCount: number
  lastMessageAt?: number
  continuation?: { nextAt?: number; failures?: number }
  persistKicks?: number
}): string {
  if (input.requestId) return `req:${input.requestId}`
  if (input.kind === "user") return `user:${input.messageCount}:${input.lastMessageAt ?? 0}`
  return `${input.kind}:${input.continuation?.nextAt ?? 0}:${input.continuation?.failures ?? 0}:${input.persistKicks ?? 0}:${input.messageCount}`
}

/** Совместимость имён лимитов (тесты и заметки); значения — policy/table.ts. */
export { MAX_PERSIST_KICKS, MAX_PERSIST_CONSECUTIVE_FAILURES, MAX_PERSIST_STAGNANT_KICKS, STAGNANT_SWITCH_THRESHOLD } from "../policy/table"
