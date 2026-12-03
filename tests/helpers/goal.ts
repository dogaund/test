/**
 * ARCH6 §3: тестовый оракул формата цели ≤ v41.
 *
 * Состояние цели хранится одной записью chat.goal (core/goal/record.ts).
 * Сценарные тесты ARCH5 сформулированы в терминах прежних полей
 * (continuation / persistKicks / persistSatisfied / goalDecision / …):
 *  - legacyGoal(chat) — ПРОИЗВОДНЫЙ вид этих полей из записи (только чтение);
 *  - setLegacyGoal(chat, поля) — подготовка данных теста в старом формате с
 *    немедленной миграцией (тот же путь, что чтение старого чата с диска).
 */
import { goalOf, type GoalRecord } from "@/lib/mcp-hub/agent/core/goal/record"
import { migrateChatGoal, type LegacyGoalFields } from "@/lib/mcp-hub/agent/core/goal/migrate"

export interface LegacyGoalView {
  goal?: NonNullable<GoalRecord["spec"]>
  goalDecision?: GoalRecord["decision"]
  continuation?: NonNullable<LegacyGoalFields["continuation"]>
  persistKicks: number
  persistSatisfied?: true
  persistUserResolution?: GoalRecord["resolution"]
  lastCommittedClaim?: string
}

export function legacyGoal(chat: { goal?: GoalRecord } | null | undefined): LegacyGoalView {
  const record = goalOf(chat)
  const { status, kicks, ...rest } = record.phase
  const continuation = status === "idle" || status === "done" ? undefined : {
    ...rest,
    status: status === "waiting_retry" || status === "waiting_continue" ? "waiting" as const : status,
    reason: rest.reason ?? "",
    nextAt: rest.nextAt ?? 0,
    failures: rest.failures ?? 0,
  }
  return {
    goal: record.spec,
    goalDecision: record.decision,
    continuation,
    persistKicks: kicks,
    persistSatisfied: status === "done" ? true : undefined,
    persistUserResolution: record.resolution,
    lastCommittedClaim: record.lastClaim,
  }
}

export function setLegacyGoal<T extends object>(chat: T, fields: LegacyGoalFields): T {
  Object.assign(chat, fields)
  return migrateChatGoal(chat)
}
