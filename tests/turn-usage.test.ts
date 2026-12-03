import { describe, expect, it } from "vitest"
import { TurnUsageMeter, formatTurnTokenUsage } from "@/lib/mcp-hub/agent/turn-usage"
import type { WorkerCompletion } from "@/lib/mcp-hub/delegate/llm-client"
const completion = (inputTokens: number, outputTokens: number, input = true, output = true): WorkerCompletion => ({
  text: "answer", toolCalls: [], usage: { inputTokens, outputTokens }, usageReported: { input, output }, finishReason: "stop", timing: {ttftMs: null, genMs: null},
})
describe("per-answer token usage", () => {
  it("sums multiple model calls and survives JSON persistence", () => {
    const meter = new TurnUsageMeter()
    meter.begin(); meter.complete(completion(1000, 100))
    meter.begin(); meter.complete(completion(1200, 50))
    const stored = JSON.parse(JSON.stringify(meter.snapshot()))
    expect(stored).toMatchObject({ inputTokens: 2200, outputTokens: 150, requests: 2, inputIncomplete: false })
    expect(formatTurnTokenUsage(stored)).toContain("Итого 2 350 ток.")
  })
  it("does not label estimates as provider-reported usage", () => {
    const meter = new TurnUsageMeter(); meter.begin(); meter.complete(completion(400, 20, true, false))
    expect(formatTurnTokenUsage(meter.snapshot())).toBe("Вход 400 · Выход ≈20 · Итого ≈420 ток.")
  })
  it("keeps missing input unknown instead of claiming zero", () => {
    const meter = new TurnUsageMeter(); meter.begin(); meter.complete(completion(0, 20, false, true))
    expect(formatTurnTokenUsage(meter.snapshot())).toBe("Вход нет данных · Выход 20 · Итого ≥20 ток.")
  })
  it("supports an explicitly reported zero", () => {
    const meter = new TurnUsageMeter(); meter.begin(); meter.complete(completion(12, 0))
    expect(formatTurnTokenUsage(meter.snapshot())).toBe("Вход 12 · Выход 0 · Итого 12 ток.")
  })
  it("marks stopped in-flight requests and failed attempts as incomplete", () => {
    const meter = new TurnUsageMeter(); meter.begin(); meter.complete(completion(100, 10)); meter.begin()
    expect(formatTurnTokenUsage(meter.snapshot())).toContain("Итого ≥110")
    meter.fail()
    expect(meter.snapshot()).toMatchObject({ requests: 2, inputTokens: 100, outputTokens: 10, inputIncomplete: true, outputIncomplete: true })
  })
  it("does not invent usage for old messages", () => {
    expect(formatTurnTokenUsage(undefined)).toBe("токены: нет данных")
    expect(formatTurnTokenUsage(new TurnUsageMeter().snapshot())).toBe("токены: нет данных")
  })
})
