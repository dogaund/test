import type { ChatMessage, ToolCall } from "../../protocol"
import type { ToolCallRecord } from "../types"
import type { TurnEndReason } from "../turn-budget"

/**
 * ТЗ-АРХ-1, Столп 3 (§3.7): единый контракт результата инструмента и
 * гарантированное закрытие батча. Выделен из tool-executor.ts в отдельный
 * модуль (бюджет строк §4.1) — самодостаточная часть Столпа-3, не тянет
 * зависимости диспетчера: используется и каркасом executeToolBatch, и
 * регрессионными тестами A-08/A-11 напрямую.
 */

export interface ToolExecutionOutcome {
  ok: boolean
  isError: boolean
  content: string
  images?: Array<{ mimeType: string; data: string; url?: string }>
  durationMs: number
  /** true только при !isError && !isMetaTool — «реальная работа» хода. */
  realWork: boolean
  /** По умолчанию true для ВСЕХ отказов/ошибок (A-11). */
  countTowardLoopGuard: boolean
  skipRestOfBatch?: boolean
  stopReason?: TurnEndReason
  stopText?: string
}

/** Строит исход по сокращённой форме (значения по умолчанию — инварианты). */
export function toolOutcome(partial: Partial<ToolExecutionOutcome> & { ok: boolean; content: string }): ToolExecutionOutcome {
  const isError = partial.isError ?? !partial.ok
  return {
    ok: partial.ok,
    isError,
    content: partial.content,
    images: partial.images,
    durationMs: partial.durationMs ?? 0,
    realWork: partial.realWork ?? (partial.ok && !isError),
    countTowardLoopGuard: partial.countTowardLoopGuard ?? true,
    skipRestOfBatch: partial.skipRestOfBatch,
    stopReason: partial.stopReason,
    stopText: partial.stopText,
  }
}

/** Заглушка для невыполненного вызова (причина — в content). */
function batchStubMessage(call: ToolCall, reason: string): ChatMessage {
  return { role: "tool", content: reason, toolCallId: call.id, toolName: call.name, economyError: true }
}

function batchStubRecord(call: ToolCall, reason: string): ToolCallRecord {
  return {
    callId: call.id,
    name: call.name,
    args: JSON.stringify(call.arguments ?? {}),
    result: reason,
    isError: true,
    durationMs: 0,
    at: Date.now(),
  }
}

/**
 * Гарантированное закрытие батча: возвращает заглушки для всех `call.id` из
 * `toolCalls`, у которых ещё нет tool-результата в `committedIds`.
 */
export function batchStubsFor(toolCalls: ToolCall[], committedIds: ReadonlySet<string>, reason: string): Array<{ message: ChatMessage; record: ToolCallRecord }> {
  const stubs: Array<{ message: ChatMessage; record: ToolCallRecord }> = []
  for (const call of toolCalls) {
    if (committedIds.has(call.id)) continue
    stubs.push({ message: batchStubMessage(call, reason), record: batchStubRecord(call, reason) })
  }
  return stubs
}
