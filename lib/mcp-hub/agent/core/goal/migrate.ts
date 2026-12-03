import type { GoalDecision } from "../goal-decision"
import type { GoalSpec } from "../goal-spec"
import { emptyGoalRecord, isGoalRecord, type GoalPhase, type GoalPhaseStatus, type GoalRecord, type GoalResolution } from "./record"

/**
 * ARCH6 §3.6: миграция формата цели v41 → v42 на границе хранения.
 *
 * Старые семь полей чата сворачиваются в одну запись `goal` при ЧТЕНИИ
 * (chat-storage / chat-pages); первая запись чата пишет уже только `goal`
 * (исходный манифест перед этим сохраняется в `<файл>.v41.bak`). Логика —
 * дословный перенос прежних goalContinuationOf / syncLegacyPersistFlag /
 * legacyGoalDecision, поэтому смысл старого чата не меняется.
 *
 * Если рядом с записью v2 оказались легаси-поля (импорт резервной копии,
 * ручная правка), они накладываются поверх записи: продолженческое поле
 * `continuation` заменяет фазу, `persistKicks` — счётчик пинков,
 * `persistSatisfied` закрывает idle-цель.
 */

/** Поля чата ≤ v41, описывавшие цель. */
export interface LegacyGoalFields {
  goal?: GoalSpec | GoalRecord
  goalDecision?: GoalDecision
  continuation?: {
    status: "waiting" | "blocked" | "stopped"
    reason: string
    nextAt: number
    failures: number
    stagnant?: number
    progressKey?: string
    stagnantModels?: string[]
    resumeAfterError?: boolean
    budgetStops?: number
  }
  persistKicks?: number
  persistSatisfied?: boolean
  persistUserResolution?: GoalResolution
  lastCommittedClaim?: string
}

const LEGACY_GOAL_KEYS = ["goalDecision", "continuation", "persistKicks", "persistSatisfied", "persistUserResolution", "lastCommittedClaim"] as const

/** Решение для легаси-чата, закрытого без доказательств (без автозапуска). */
function legacyGoalDecision(spec: GoalSpec | undefined, now: number): GoalDecision {
  return {
    goalId: spec?.goalId ?? "legacy",
    kind: spec?.kind ?? "answer",
    status: "partial",
    reasons: ["завершено прежней версией без доказательств"],
    criteria: [],
    effects: [],
    checks: [],
    revision: "r?",
    decidedAt: now,
    legacy: true,
    acceptedAt: now,
  }
}

/** Решение принято (verified|partial с отметкой) или пользователь принял завершение. */
export function goalAccepted(decision: GoalDecision | undefined, resolution: GoalResolution | undefined): boolean {
  if (decision?.acceptedAt !== undefined && (decision.status === "verified" || decision.status === "partial")) return true
  return resolution?.decision === "satisfied"
}

function phaseFromContinuation(c: NonNullable<LegacyGoalFields["continuation"]>, kicks: number): GoalPhase {
  const { status, ...rest } = c
  const mapped: GoalPhaseStatus = status === "waiting" ? (c.resumeAfterError ? "waiting_retry" : "waiting_continue") : status
  return { ...rest, status: mapped, kicks }
}

const hasOwn = (raw: object, key: string) => Object.prototype.hasOwnProperty.call(raw, key) && (raw as Record<string, unknown>)[key] !== undefined

/** Нужна ли миграция (легаси-поля или цель в формате GoalSpec). */
export function needsGoalMigration(raw: object): boolean {
  const goal = (raw as LegacyGoalFields).goal
  return LEGACY_GOAL_KEYS.some(key => hasOwn(raw, key)) || (goal !== undefined && !isGoalRecord(goal))
}

/** Запись v2 из легаси-полей (поверх существующей записи v2, если она есть). */
export function goalRecordFromLegacy(raw: LegacyGoalFields, now = Date.now()): GoalRecord {
  const base: GoalRecord = isGoalRecord(raw.goal) ? structuredClone(raw.goal) : emptyGoalRecord()
  const spec = isGoalRecord(raw.goal) ? raw.goal.spec : raw.goal
  let decision = raw.goalDecision ?? base.decision
  let resolution = raw.persistUserResolution ?? base.resolution
  // Прежний goalAccepted: флаг без отметки принятия закрывал цель сам по себе
  // (даже если решение пользователя было «continue»).
  const legacyFlagDone = raw.persistSatisfied === true && decision?.acceptedAt === undefined
  // Однократная миграция легаси-флага (прежний syncLegacyPersistFlag).
  if (raw.persistSatisfied === true && decision?.acceptedAt === undefined) {
    if (!decision) decision = legacyGoalDecision(spec, now)
    else if (decision.status === "verified" || decision.status === "partial") decision = { ...decision, acceptedAt: decision.decidedAt }
    else resolution ??= { decision: "satisfied", at: now }
  }
  const kicks = raw.persistKicks ?? base.phase.kicks ?? 0
  let phase: GoalPhase
  if (raw.continuation) phase = phaseFromContinuation(raw.continuation, kicks)
  else if (base.phase.status !== "idle" && base.phase.status !== "done") phase = { ...base.phase, kicks }
  // Без серии автопродолжений статус производен от приёмки (прежний goalContinuationOf).
  else phase = { status: goalAccepted(decision, resolution) || legacyFlagDone ? "done" : "idle", kicks }
  const record: GoalRecord = { v: 2, phase }
  if (spec) record.spec = spec
  if (decision) record.decision = decision
  if (resolution) record.resolution = resolution
  const claim = raw.lastCommittedClaim ?? base.lastClaim
  if (claim) record.lastClaim = claim
  return record
}

/** Миграция чата/метаданных НА МЕСТЕ: легаси-поля сворачиваются в goal и удаляются. */
export function migrateChatGoal<T extends object>(raw: T, now = Date.now()): T {
  if (!needsGoalMigration(raw)) return raw
  const legacy = raw as T & LegacyGoalFields
  const record = goalRecordFromLegacy(legacy, now)
  for (const key of LEGACY_GOAL_KEYS) delete (legacy as Record<string, unknown>)[key]
  ;(legacy as Record<string, unknown>).goal = record
  return raw
}
