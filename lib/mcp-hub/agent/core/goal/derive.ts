import type { GoalDecision } from "../goal-decision"
import { goalOf, type GoalHolder, type GoalRecord, type GoalResolution } from "./record"

/**
 * ARCH6 §3.1: ПРОИЗВОДНЫЕ значения цели. Хранить их запрещено — только
 * вычислять из записи chat.goal. Клиент-безопасный модуль (UI импортирует его
 * напрямую): только типы и чистые функции.
 */

/** Цель закрыта (done): решение принято или пользователь принял завершение. */
export function isGoalDone(holder: GoalHolder | GoalRecord | null | undefined): boolean {
  return recordOf(holder).phase.status === "done"
}

/** Ждёт ли цель продолжения (индекс планировщика). */
export function awaitsContinuation(holder: GoalHolder | GoalRecord | null | undefined, continueAcrossTurns: boolean): boolean {
  if (!continueAcrossTurns) return false
  const status = recordOf(holder).phase.status
  return status === "waiting_retry" || status === "waiting_continue" || status === "blocked"
}

/** Серия автопродолжений остановлена пользователем/редактированием. */
export function isContinuationStopped(holder: GoalHolder | GoalRecord | null | undefined): boolean {
  return recordOf(holder).phase.status === "stopped"
}

/** Баннер автопродолжения в чате (UI). undefined — показывать нечего. */
export interface ContinuationBanner {
  status: "waiting" | "blocked" | "stopped"
  reason: string
  nextAt: number
}

export function continuationBanner(holder: GoalHolder | GoalRecord | null | undefined): ContinuationBanner | undefined {
  const phase = recordOf(holder).phase
  if (phase.status === "idle" || phase.status === "done") return undefined
  const status = phase.status === "waiting_retry" || phase.status === "waiting_continue" ? "waiting" : phase.status
  return { status, reason: phase.reason ?? "", nextAt: phase.nextAt ?? 0 }
}

/** Входы бейджа статуса цели (UI). */
export interface GoalBadgeView {
  decision?: GoalDecision
  /** Цель закрыта без решения (легаси: завершено прежней версией). */
  legacySatisfied: boolean
  userResolution?: GoalResolution
}

export function goalBadgeView(holder: GoalHolder | GoalRecord | null | undefined): GoalBadgeView {
  const record = recordOf(holder)
  return { decision: record.decision, legacySatisfied: record.phase.status === "done", userResolution: record.resolution }
}

function recordOf(holder: GoalHolder | GoalRecord | null | undefined): GoalRecord {
  if (holder && (holder as GoalRecord).v === 2) return holder as GoalRecord
  return goalOf(holder as GoalHolder | null | undefined)
}
