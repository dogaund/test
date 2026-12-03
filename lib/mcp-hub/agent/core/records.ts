import { effectiveCalls } from "../../effective-calls"
import { isMetaCall } from "../classify"

/**
 * ТЗ-АРХ-1 (Столп 4, §4.2 DAG): общие предикаты над записями хода
 * (ToolCallRecord) — без зависимостей от session.ts, чтобы FSM-модули
 * ядра (persist-fsm / continuation-fsm / supervisor-controller) не
 * создавали циклических импортов с оркестратором.
 */

export function safeParseRecordArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}

/** Мета-вызов по записи хода: имя + сериализованные args (ТЗ-3 B6). */
export function isMetaRecord(name: string, args: string | undefined): boolean {
  return isMetaCall({ name, arguments: safeParseRecordArgs(args) })
}

function isDelegateOrStatusTool(name: string): boolean {
  return /(?:^|__)(?:delegate|task_status)$/.test(name)
}

export function delegateRecordHasAppliedEdits(r: { name: string; args: string; result: string; isError?: boolean }): boolean {
  if (r.isError || !r.result) return false
  const calls = effectiveCalls({ name: r.name, arguments: safeParseRecordArgs(r.args) })
  if (!calls.some(inner => isDelegateOrStatusTool(inner.name))) return false
  // Быстрая предпроверка без дорогого JSON.parse на больших ответах.
  if (!r.result.includes('"fileEdits"')) return false
  try {
    const parsed = JSON.parse(r.result) as { fileEdits?: Array<{ status?: string }> }
    if (Array.isArray(parsed?.fileEdits) && parsed.fileEdits.some(e => e?.status === "applied")) return true
  } catch {
    // Результат обёрнут в batch_call-текст или усечён arrivalCap — проверяем
    // структурный маркер applied-правки внутри секции fileEdits.
    if (/"fileEdits"\s*:\s*\[[\s\S]*?"status"\s*:\s*"applied"/.test(r.result)) return true
  }
  return false
}
