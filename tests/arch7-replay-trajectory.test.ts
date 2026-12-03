/**
 * ARCH7 реплей: разбор траектории в сценарий модели (tests/replay/trajectory.ts).
 * Регрессия 2026-12-02: хаб шлёт llm-wait и до запроса, и после ответа —
 * разбор по стриму делил один ответ на два шага, реплей обрывался на 4 из 8.
 */
import { describe, expect, it } from "vitest"
import { parseTrajectory } from "./replay/trajectory"

const jsonl = (events: object[]) => events.map((e, i) => JSON.stringify({ eventId: i + 1, ...e })).join("\n")

describe("ARCH7 реплей: parseTrajectory", () => {
  it("стрим: второй llm-wait того же ответа не открывает новый шаг", () => {
    const t = parseTrajectory(jsonl([
      { type: "turn-start", kind: "user" },
      { type: "llm-wait" },
      { type: "assistant-preview", text: "Смотрю" },
      { type: "request-usage" },
      { type: "llm-wait" },
      { type: "assistant-text", text: "Смотрю" },
      { type: "tool-start", callId: "a", name: "read_file_range", args: { path: "x" } },
      { type: "tool-end", callId: "a", name: "read_file_range", result: "1" },
      { type: "llm-wait" },
      { type: "assistant-preview", text: "Готово" },
      { type: "request-usage" },
      { type: "llm-wait" },
      { type: "done" },
    ]))
    expect(t.source).toBe("stream")
    expect(t.steps.map(s => [s.text, s.toolCalls.map(c => c.name)])).toEqual([["Смотрю", ["read_file_range"]], ["Готово", []]])
  })

  it("model-call: сценарий ровно из записанных запросов, эвристики не участвуют", () => {
    const t = parseTrajectory(jsonl([
      { type: "turn-start", kind: "user" },
      { type: "llm-wait" },
      { type: "model-call", kind: "first", text: "", toolCalls: [{ id: "a", name: "tasks__set", arguments: {} }, { id: "b", name: "code_outline", arguments: { path: "/p" } }], requestHash: "h1", messages: 2 },
      { type: "llm-wait" },
      // tool-start внутреннего инструмента потерян — model-call его всё равно знает
      { type: "tool-end", callId: "a", name: "tasks__set", result: "ok" },
      { type: "tool-start", callId: "b", name: "code_outline", args: { path: "/p" } },
      { type: "tool-end", callId: "b", name: "code_outline", result: "o" },
      { type: "llm-wait" },
      { type: "model-call", kind: "tool-round", text: "Готово", toolCalls: [], requestHash: "h2", messages: 4 },
    ]))
    expect(t.source).toBe("model-call")
    expect(t.steps).toEqual([
      { text: "", toolCalls: [{ id: "a", name: "tasks__set", arguments: {} }, { id: "b", name: "code_outline", arguments: { path: "/p" } }] },
      { text: "Готово", toolCalls: [] },
    ])
    expect(t.tools.get("code_outline")?.[0]?.result).toBe("o")
  })
})
