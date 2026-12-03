"use client"
import type { GoalDecision } from "@/lib/mcp-hub/agent/core/goal-decision"

/**
 * ТЗ V39-01/03: статус цели чата — тот же GoalDecision, что принят сессией и
 * записан на диск (виден и после перезагрузки). Закрытые цели без решения
 * (легаси ≤ v41) показываются как «завершено ранее (без доказательств)» —
 * legacy/unverified, без самозапуска. Входы — goalBadgeView (core/goal/derive).
 */
const LABEL: Record<string, { text: string; cls: string }> = {
  verified: { text: "выполнено и проверено", cls: "border-emerald-500/40 text-emerald-600 dark:text-emerald-400" },
  partial: { text: "частично / не проверено", cls: "border-amber-500/40 text-amber-600 dark:text-amber-400" },
  needs_work: { text: "не завершено", cls: "border-border text-muted-foreground" },
  blocked: { text: "заблокировано", cls: "border-destructive/50 text-destructive" },
  needs_approval: { text: "нужно решение пользователя", cls: "border-destructive/50 text-destructive" },
  legacy_unverified: { text: "завершено ранее (без доказательств)", cls: "border-border text-muted-foreground" },
}

export function GoalStatusBadge({ decision, legacySatisfied, userResolution }: { decision?: GoalDecision | null; legacySatisfied?: boolean; userResolution?: { decision: "continue" | "satisfied"; at: number } }) {
  // ARCH5 §3.2.2: легаси-чаты мигрируются в GoalDecision { partial, legacy: true }.
  const status = decision?.legacy ? "legacy_unverified" : decision?.status ?? (legacySatisfied ? "legacy_unverified" : null)
  if (!status) return null
  const label = LABEL[status] ?? LABEL.needs_work
  const title = decision
    ? [...decision.criteria.map(c => `${c.status === "passed" ? "✓" : c.status === "failed" ? "✗" : "?"} ${c.report}`), ...(decision.reasons.length ? [`причины: ${decision.reasons.join("; ")}`] : [])].join("\n")
    : "Чат завершён в прежней версии: доказательства выполнения не сохранялись."
  return (
    <div className="px-3 py-1">
      <span title={title} data-goal-status={status} className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] ${label.cls}`}>
        Цель: {label.text}
      </span>
      {userResolution?.decision === "satisfied" && status !== "verified" && (
        <span className="ml-2 text-[11px] text-muted-foreground">пользователь принял завершение вручную (это не проверка)</span>
      )}
    </div>
  )
}
