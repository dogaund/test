import { describe, expect, it } from "vitest"
import { latestToolExchangeBoundary, serverCompactionRange } from "@/lib/mcp-hub/agent/server-compaction"
import type { ChatMessage } from "@/lib/mcp-hub/delegate/llm-client"

const call = (id: string) => ({ id, name: "read", arguments: {} })
const assistantCalls = (...ids: string[]): ChatMessage => ({ role: "assistant", content: "", toolCalls: ids.map(call) } as ChatMessage)
const result = (id: string): ChatMessage => ({ role: "tool", toolName: "read", toolCallId: id, content: "результат " + id + " " + "x".repeat(400) })
const system: ChatMessage = { role: "system", content: "fixed" }

function pendingTurn(exchanges: number, parallel = 1): ChatMessage[] {
  const messages: ChatMessage[] = [system, { role: "user", content: "сделай большую задачу" }]
  for (let index = 0; index < exchanges; index++) {
    const ids = Array.from({ length: parallel }, (_, part) => `c${index}_${part}`)
    messages.push(assistantCalls(...ids), ...ids.map(result))
  }
  return messages
}
const unclosedCalls = (tail: ChatMessage[]) => {
  const answered = new Set(tail.filter(message => message.role === "tool").map(message => message.toolCallId))
  return tail.flatMap(message => message.toolCalls ?? []).filter(item => !answered.has(item.id))
}

describe("TZ2 1.6: граница in-turn сжатия при трёх формах хвоста", () => {
  it("форма 1: user → assistant(tool_use) → tool_result — режем на границе обмена, хвост начинается с tool_use и закрыт", () => {
    const messages = pendingTurn(60)
    const range = serverCompactionRange(messages, undefined, { tailBudget: 4000 })
    expect(range).not.toBeNull()
    expect(range!.needsBridge).toBe(true)
    expect(messages[range!.end].role).toBe("assistant")
    expect(messages[range!.end].toolCalls?.length).toBeGreaterThan(0)
    expect(messages[range!.end - 1].role).toBe("tool")
    expect(messages.at(-1)!.role).toBe("tool")
    expect(unclosedCalls(messages.slice(range!.end))).toHaveLength(0)
  })

  it("форма 1б: параллельный пакет вызовов не разрезается между tool_result", () => {
    const messages = pendingTurn(40, 3)
    const range = serverCompactionRange(messages, undefined, { tailBudget: 4000 })
    expect(range).not.toBeNull()
    expect(messages[range!.end].toolCalls).toHaveLength(3)
    expect(unclosedCalls(messages.slice(range!.end))).toHaveLength(0)
    expect(unclosedCalls(messages.slice(0, range!.end))).toHaveLength(0)
  })

  it("форма 1в: один обмен и больше нечего резать — диапазона нет, без падения", () => {
    expect(serverCompactionRange(pendingTurn(1), undefined, { tailBudget: 4000 })).toBeNull()
    expect(latestToolExchangeBoundary(pendingTurn(1), 1, 4000)).toBe(-1)
  })

  it("форма 2: user → assistant(text) — ход завершён, резать внутри хода нечего", () => {
    const messages: ChatMessage[] = [system, { role: "user", content: "вопрос" }, { role: "assistant", content: "ответ " + "y".repeat(2000) }]
    expect(serverCompactionRange(messages, undefined, { tailBudget: 4000 })).toBeNull()
    expect(serverCompactionRange(messages)).toBeNull()
  })

  it("форма 3: assistant(text) → user — обычная граница по запросу пользователя, без моста и без in-turn", () => {
    const messages: ChatMessage[] = [
      system,
      { role: "user", content: "первая задача" },
      assistantCalls("a"), result("a"),
      { role: "assistant", content: "готово, вот итог " + "z".repeat(2000) },
      { role: "user", content: "новый вопрос" },
    ]
    const withFlag = serverCompactionRange(messages, undefined, { tailBudget: 4000 })
    const without = serverCompactionRange(messages)
    expect(withFlag).toEqual({ start: 1, end: 5 })
    expect(without).toEqual({ start: 1, end: 5 })
    expect(withFlag!.needsBridge).toBeUndefined()
  })

  it("текстовый assistant без вызовов не становится началом хвоста in-turn", () => {
    const messages: ChatMessage[] = [
      system, { role: "user", content: "задача" },
      assistantCalls("a"), result("a"),
      { role: "assistant", content: "промежуточный комментарий без вызовов" },
    ]
    expect(latestToolExchangeBoundary(messages, 1, 40000)).toBe(-1)
    messages.push(assistantCalls("b"), result("b"))
    expect(latestToolExchangeBoundary(messages, 1, 40000)).toBe(-1)
    messages.push(assistantCalls("c"), result("c"))
    expect(latestToolExchangeBoundary(messages, 1, 40000)).toBe(messages.length - 2)
  })
})
