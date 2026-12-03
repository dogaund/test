/**
 * [unit] Delta-Read (ТЗ-c22 E-02): при повторном чтении ИЗМЕНИВШЕГОСЯ файла
 * рождается компактный дифф вместо полной простыни (гейты: ≥ 350 токенов,
 * экономия ≥ 45%, доля изменений ≤ 35%, глубина цепочки ≤ 2).
 *
 * ARCH5 §4.1/§4.2: единая таблица краевых случаев Delta-Read. Инварианты
 * реконструкции (50 seeded-мутаций), видимость удаления, гейт доли изменений
 * и baseOrdinal — в матрице tests/arch-invariants-agent.test.ts (A-02).
 */
import { describe, expect, it } from "vitest"
import { ingestToolResult } from "@/lib/mcp-hub/agent/core/tool-result-ingestor"
import type { ChatMessage, ToolCall } from "@/lib/mcp-hub/delegate/llm-client"

const readCall = (id: string, pathName: string, args: Record<string, unknown> = {}): ToolCall => ({ id, name: "fs__read_file", arguments: { path: pathName, ...args } })
const baseLines = Array.from({ length: 120 }, (_, i) => `строка данных номер ${i} с текстом достаточной длины ${"y".repeat(20)}`)
const baseText = baseLines.join("\n")

function historyWithBaseRead(callArgs: Record<string, unknown> = {}, baseContent: string = baseText): { history: ChatMessage[]; call: ToolCall } {
  const call = readCall("r1", "/big.ts", callArgs)
  const history: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "task" },
    { role: "assistant", content: "", toolCalls: [call] },
    { role: "tool", content: baseContent, toolCallId: "r1", toolName: "fs__read_file" },
    { role: "assistant", content: "прочитал" },
  ]
  return { history, call }
}

describe("E-02: Delta-Read", () => {
  it("правка 3 строк → компактный дифф с маркером [Delta-Read#1 и экономией ≥ 45%", () => {
    const { history } = historyWithBaseRead()
    const changed = [...baseLines]
    changed[50] = "ИЗМЕНЁННАЯ строка 50 (новая версия с текстом)"
    changed[51] = "ИЗМЕНЁННАЯ строка 51 (новая версия с текстом)"
    changed[90] = "Ещё одна правка в строке 90 совершенно другого блока"
    const outcome = ingestToolResult({ history, call: readCall("r2", "/big.ts"), content: changed.join("\n"), isError: false })
    expect(outcome.deltaRead).toBe(true)
    expect(outcome.content).toContain("[Delta-Read#1:")
    expect(outcome.deltaSavedTokens ?? 0).toBeGreaterThan(0)
    // Гейт окупаемости: дифф ≤ 55% полного текста.
    expect(outcome.content.length).toBeLessThan(0.55 * changed.join("\n").length)
  })

  it("неизменившийся файл → прежний дедуп-указатель recall (не дельта)", () => {
    const { history } = historyWithBaseRead()
    const outcome = ingestToolResult({ history, call: readCall("r2", "/big.ts"), content: baseText, isError: false })
    expect(outcome.deltaRead).toBeUndefined()
    expect(outcome.content).toContain("recall:")
  })

  // ARCH5 §4.1: гейт читаемости — единая строка матрицы arch-invariants-agent «сдвиг > 30% строк»

  it("мелкий файл (< 350 токенов) → полный текст", () => {
    const small = ["function a() {", "  return 1", "}", ""].join("\n")
    const call = readCall("s1", "/small.ts")
    const history: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", content: small, toolCallId: "s1", toolName: "fs__read_file" },
      { role: "assistant", content: "ok" },
    ]
    const outcome = ingestToolResult({ history, call: readCall("s2", "/small.ts"), content: small.replace("return 1", "return 2"), isError: false })
    expect(outcome.deltaRead).toBeUndefined()
  })

  it("цепочка дельт ограничена глубиной 2", () => {
    const { history } = historyWithBaseRead()
    // Первая дельта от полного чтения.
    const step1 = ingestToolResult({ history, call: readCall("r2", "/big.ts"), content: [...baseLines.slice(0, 50), "новая строка A", ...baseLines.slice(51)].join("\n"), isError: false })
    expect(step1.deltaRead).toBe(true)
    // Вторая дельта — от дельты (глубина 2, допустимо).
    const history2: ChatMessage[] = [...history, { role: "assistant", content: "", toolCalls: [readCall("r2", "/big.ts")] }, { role: "tool", content: step1.content, toolCallId: "r2", toolName: "fs__read_file", economyOriginals: [{ role: "tool", content: [...baseLines.slice(0, 50), "новая строка A", ...baseLines.slice(51)].join("\n"), toolCallId: "r2", toolName: "fs__read_file" }] } as ChatMessage, { role: "assistant", content: "шаг" }]
    const step2 = ingestToolResult({ history: history2, call: readCall("r3", "/big.ts"), content: [...baseLines.slice(0, 50), "новая строка B", ...baseLines.slice(51)].join("\n"), isError: false })
    expect(step2.deltaRead).toBe(true)
    expect(step2.content).toContain("[Delta-Read#2:")
    // Третья дельта — от дельты глубины 2: НЕ строится (полный текст).
    const history3: ChatMessage[] = [...history2, { role: "assistant", content: "", toolCalls: [readCall("r3", "/big.ts")] }, { role: "tool", content: step2.content, toolCallId: "r3", toolName: "fs__read_file", economyOriginals: [{ role: "tool", content: [...baseLines.slice(0, 50), "новая строка B", ...baseLines.slice(51)].join("\n"), toolCallId: "r3", toolName: "fs__read_file" }] } as ChatMessage, { role: "assistant", content: "шаг" }]
    const step3 = ingestToolResult({ history: history3, call: readCall("r4", "/big.ts"), content: [...baseLines.slice(0, 50), "новая строка C", ...baseLines.slice(51)].join("\n"), isError: false })
    expect(step3.deltaRead).toBeUndefined()
  })
})

describe("Delta-Read: нумерация диапазона и вставки (бывш. c22-rev2 P0-1)", () => {
  it("база — диапазонное чтение (offset 60): срез берётся от baseStart, а не от начала файла", () => {
    // offset=60, limit=60 (1-based) → строки 60..119.
    const baseRange = baseLines.slice(59, 119).join("\n")
    const { history } = historyWithBaseRead({ offset: 60, limit: 60 }, baseRange)
    // Новое чтение того же диапазона: правка строки 70 (1-based; индекс 10 среза).
    const changed = [...baseLines.slice(59, 119)]
    changed[10] = "ИЗМЕНЁННАЯ строка 70 (новая версия с текстом)"
    const outcome = ingestToolResult({ history, call: readCall("r2", "/big.ts", { offset: 60, limit: 60 }), content: changed.join("\n"), isError: false })
    expect(outcome.deltaRead).toBe(true)
    // Номер строки в диффе — 70 (1-based файла), а не 11 (индекс среза+1).
    expect(outcome.content).toContain("-70")
    expect(outcome.content).toContain("+70")
  })

  it("вставка в середину: нумерация новой версии расходится со старой после вставки", () => {
    const { history } = historyWithBaseRead()
    const changed = [...baseLines.slice(0, 50), "НОВАЯ СТРОКА ВСТАВЛЕНА", ...baseLines.slice(50)]
    const outcome = ingestToolResult({ history, call: readCall("r2", "/big.ts"), content: changed.join("\n"), isError: false })
    expect(outcome.deltaRead).toBe(true)
    // Вставленная строка помечена +, её номер в НОВОЙ версии = 51.
    expect(outcome.content).toContain("+51")
  })
})
