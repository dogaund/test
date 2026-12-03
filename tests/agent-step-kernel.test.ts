import { describe, expect, it } from "vitest"
import { CONTINUE, RETRY, done, runStepLoop, type StepOutcome, type StepPhases, type StepReply } from "@/lib/mcp-hub/agent/core/step-kernel"

/**
 * [unit] ARCH5 §3.3.2: общий исполняемый конвейер итерации (step-kernel).
 * На нём работают и TurnStepEngine главного агента, и WorkerSession
 * дочернего воркера (гард R9-single-runtime) — поэтому порядок фаз и
 * семантика исходов закрепляются здесь один раз для обеих ролей.
 */

type Script = Array<{ guard?: StepOutcome<string> | null; request?: StepOutcome<string>; tools?: boolean; outcome?: StepOutcome<string> }>

function phases(script: Script, log: string[], exhausted = "exhausted"): StepPhases<string, StepReply> {
  let step = 0
  const current = () => script[Math.min(step, script.length - 1)]!
  return {
    beginRequest: iter => { log.push(`begin:${iter}`) },
    guard: iter => { log.push(`guard:${iter}`); return current().guard ?? null },
    request: async iter => {
      log.push(`request:${iter}`)
      const s = current()
      if (s.request) { step++; return s.request }
      return { kind: "reply", reply: { text: "t", toolCalls: s.tools ? [{ id: `c${iter}`, name: "fs__read_file", arguments: {} }] : [] } }
    },
    evaluateText: async (_reply, iter) => { log.push(`text:${iter}`); return script[step++]?.outcome ?? CONTINUE },
    executeTools: async (_reply, iter) => { log.push(`tools:${iter}`); return script[step++]?.outcome ?? CONTINUE },
    exhausted: () => { log.push("exhausted"); return exhausted },
  }
}

describe("[unit] step-kernel: runStepLoop — порядок фаз и исходы", () => {
  it("порядок фаз итерации: begin → guard → request → (tools | text)", async () => {
    const log: string[] = []
    const result = await runStepLoop(5, phases([{ tools: true }, { outcome: done("ok") }], log))
    expect(result).toBe("ok")
    expect(log).toEqual(["begin:0", "guard:0", "request:0", "tools:0", "begin:1", "guard:1", "request:1", "text:1"])
  })

  it.each([
    ["continue до предела → exhausted()", [{ outcome: CONTINUE }], 3, "exhausted", 3],
    ["done на 2-й итерации → результат роли, exhausted не вызывается", [{ outcome: CONTINUE }, { outcome: done("final") }], 5, "final", 2],
    ["guard=done (стоп/лимиты) → результат без запроса", [{ guard: done("stopped") }], 5, "stopped", 0],
    ["request=done (бюджет до транспорта) → результат без оценки ответа", [{ request: done("budget") }], 5, "budget", 1],
  ] as Array<[string, Script, number, string, number]>)("%s", async (_name: string, script: Script, max: number, expected: string, requests: number) => {
    const log: string[] = []
    expect(await runStepLoop(max, phases(script, log))).toBe(expected)
    expect(log.filter(entry => entry.startsWith("request:")).length).toBe(requests)
    expect(log.includes("exhausted")).toBe(expected === "exhausted")
  })

  it("retry повторяет ту же итерацию: счётчик не растёт (ротация после 429)", async () => {
    const log: string[] = []
    const result = await runStepLoop(2, phases([{ request: RETRY }, { request: RETRY }, { outcome: CONTINUE }, { outcome: done("ok") }], log))
    expect(result).toBe("ok")
    // Две ротации не съели бюджет итераций: обе полезные итерации — 0 и 1.
    expect(log.filter(entry => entry.startsWith("request:"))).toEqual(["request:0", "request:0", "request:0", "request:1"])
  })

  it("guard=retry тоже не расходует итерацию; guard=continue — расходует", async () => {
    const log: string[] = []
    let guards = 0
    const result = await runStepLoop(2, {
      ...phases([{ outcome: CONTINUE }, { outcome: CONTINUE }], log),
      guard: () => (++guards === 1 ? RETRY : guards === 2 ? CONTINUE : null),
    })
    expect(result).toBe("exhausted")
    // guard#1 retry (итерация 0 снова), guard#2 continue (итерация 0 пропущена), итерация 1 — запрос.
    expect(log.filter(entry => entry.startsWith("request:"))).toEqual(["request:1"])
  })

  it("maxIterations = 0 → сразу exhausted, без единой фазы", async () => {
    const log: string[] = []
    expect(await runStepLoop(0, phases([{ outcome: done("never") }], log))).toBe("exhausted")
    expect(log).toEqual(["exhausted"])
  })
})
