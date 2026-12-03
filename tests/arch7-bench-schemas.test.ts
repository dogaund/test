/**
 * ARCH7: схемы на стыках замера (bench/schemas.mjs) ловят «тихие» дефекты
 * стенда, которые раньше доходили до отчёта как null/0/строка.
 */
import { describe, expect, it } from "vitest"
import { validateMetrics, validateTrajectory } from "../bench/schemas.mjs"
import { classifyRun } from "../scripts/arch7-ab-lib.mjs"

function goodMetrics(): Record<string, unknown> {
  return {
    inputTokens: 100, outputTokens: 10, reasoningTokens: null, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
    cost: 0.001, costFree: false, iterations: 2, toolCalls: 1, toolNames: {}, requestUsage: [{ kind: "first", providerId: "p", input: 50, cacheRead: 0, cacheWrite: 0 }],
    compressions: 0, emergencyCompressions: 0, ttftMs: 120, durationMs: 900, endReason: "final", failure: null,
    explorationCallsBeforeFirstEdit: null, failedEdits: null, guardViolations: 0, continuationCacheHitRate: null, verifyOutputTokens: 0,
    servedBy: [], effectiveConfig: { experiments: [] }, unknownToolCalls: { count: 0, names: {} }, censored: false,
    iterationLimit: null, doneEvent: { type: "done" }, transientErrors: [], turnKinds: { user: 1 },
    truncated: false, streamsWithoutDone: 0, benchDeadlineHit: false, eventsIncomplete: false, engineRequests: 2,
    weighted_input_cost: null, cache_hit_ratio: 0, overflow_errors: 0, physical_fail: 0, rereads: 0, filesTouched: 1, compactions_per_task: 0,
  }
}

describe("bench/schemas.mjs: метрики прогона", () => {
  it("корректные метрики проходят", () => {
    expect(validateMetrics(goodMetrics())).toEqual([])
  })
  it("ttftMs строкой (дефект 'ttft') — ошибка", () => {
    expect(validateMetrics({ ...goodMetrics(), ttftMs: "ttft" }).join()).toMatch(/ttftMs: ожидалось целое/)
  })
  it("завершённый ход без запросов к модели — ошибка (request-usage потерялись)", () => {
    expect(validateMetrics({ ...goodMetrics(), engineRequests: 0, requestUsage: [] }).join()).toMatch(/engineRequests/)
  })
  it("завершённый ход без effectiveConfig — ошибка (доставку руки не проверить)", () => {
    expect(validateMetrics({ ...goodMetrics(), effectiveConfig: null }).join()).toMatch(/effectiveConfig/)
  })
  it("стоимость 0 при ненулевом входе без costFree — ошибка (нет тарифа)", () => {
    expect(validateMetrics({ ...goodMetrics(), cost: 0 }).join()).toMatch(/нет тарифа/)
    expect(validateMetrics({ ...goodMetrics(), cost: 0, costFree: true })).toEqual([])
  })
  it("доля вне 0..1 — ошибка", () => {
    expect(validateMetrics({ ...goodMetrics(), cache_hit_ratio: 1.5 }).join()).toMatch(/cache_hit_ratio/)
  })
  it("нарушение схемы делает прогон harness даже при решённой задаче", () => {
    expect(classifyRun({ success: true, schemaBroken: true })).toBe("harness")
    expect(classifyRun({ success: true })).toBe("ok")
  })
})

describe("bench/schemas.mjs: траектория", () => {
  const mc = (text: string) => JSON.stringify({ type: "model-call", kind: "first", text, toolCalls: [], requestHash: "h" })
  it("model-call столько же, сколько запросов хода — ок", () => {
    expect(validateTrajectory([mc("a"), mc("b")].join("\n"), { engineRequests: 2 })).toEqual([])
  })
  it("model-call меньше запросов — ошибка (сценарий реплея неполон)", () => {
    expect(validateTrajectory(mc("a"), { engineRequests: 2 }).join()).toMatch(/model-call 1, а запросов хода 2/)
  })
  it("событие без обязательного поля и не-JSON строка — ошибки", () => {
    const errs = validateTrajectory([JSON.stringify({ type: "tool-end", callId: "c", name: "n", ok: true }), "{oops"].join("\n"))
    expect(errs.join()).toMatch(/tool-end\)\.result/)
    expect(errs.join()).toMatch(/не JSON/)
  })
  it("пустая траектория — ошибка", () => {
    expect(validateTrajectory("")).toEqual(["trajectory: пустая"])
  })
})
