/**
 * 2026-12-05: манипуляционная проверка срабатывания методики (scripts/arch7-ab-lib.mjs).
 * Аудит klio: X2/X14/X11 шли A/A при доставленном флаге — методика ни разу не
 * срабатывала. Эксперимент с полем activation получает вердикт только если рука B
 * срабатывала в доле ≥ minShare измеренных прогонов; 0 активаций — недействителен.
 */
import { describe, expect, it } from "vitest"
import { EXPERIMENTS, activationSummary, applyActivationGate, activationProbeFailed, runActivationCount, ACTIVATION_PROBE_RUNS } from "../scripts/arch7-ab-lib.mjs"

type Run = { arm: string; task: string; metrics: { inputTokens: number | null; methodActivations?: Record<string, number> } | null }
const run = (arm: string, task: string, acts?: Record<string, number>, inputTokens: number | null = 1000): Run => ({ arm, task, metrics: { inputTokens, ...(acts ? { methodActivations: acts } : {}) } })
const exp = { id: "XT", methodology: "m", activation: { names: ["a", "b"], minShare: 0.5 } }

describe("activation: реестр", () => {
  it("каждая переделанная методика объявляет срабатывание", () => {
    const expected: Record<string, string> = { X2: "lazy-threshold", X3: "repo-map-state", X4: "script-tools", X6: "patch-syntax-check", X10: "structural-grep", X11: "hook-verify", X14: "cheap-summary", X18: "lazy-code-index" }
    for (const [id, name] of Object.entries(expected)) {
      const e = EXPERIMENTS.find(x => x.id === id)!
      expect(e.activation?.names, id).toEqual([name])
      expect(e.activation!.minShare, id).toBeGreaterThan(0)
    }
  })
})

describe("activation: сводка и ворота", () => {
  it("runActivationCount суммирует по любому из имён; без метрик — 0", () => {
    expect(runActivationCount({ methodActivations: { a: 2, b: 1, c: 5 } }, ["a", "b"])).toBe(3)
    expect(runActivationCount({}, ["a"])).toBe(0)
    expect(runActivationCount(null, ["a"])).toBe(0)
  })
  it("без поля activation — проверка не требуется", () => {
    expect(activationSummary({ id: "X1" }, [run("B", "t1")])).toBeNull()
    const d = { id: "X1", status: "принято" }
    expect(applyActivationGate(d, null)).toBe(d)
  })
  it("0 активаций в B — недействителен (activation-missing), исходное решение сохранено", () => {
    const runs = [run("A", "t1"), run("B", "t1"), run("B", "t2", { c: 3 }), run("B", "t3", undefined, null)]
    const s = activationSummary(exp, runs)!
    expect(s).toMatchObject({ bRuns: 2, activatedRuns: 0, total: 0, ok: false })
    expect(s.reason).toMatch(/ни разу не сработала/)
    const g = applyActivationGate({ id: "XT", methodology: "m", status: "принято", quality: { ok: true } }, s)
    expect(g).toMatchObject({ status: "нужно больше данных", reasonCode: "activation-missing", invalid: true, uncheckedDecision: { status: "принято" }, quality: { ok: true } })
  })
  it("доля ниже minShare — недействителен; на пороге и выше — решение проходит с приложенной сводкой", () => {
    const low = activationSummary(exp, [run("B", "t1", { a: 1 }), run("B", "t2"), run("B", "t3")])!
    expect(low).toMatchObject({ activatedRuns: 1, bRuns: 3, ok: false })
    expect(low.reason).toMatch(/1 из 3/)
    const ok = activationSummary(exp, [run("B", "t1", { a: 1 }), run("B", "t2", { b: 4 }), run("B", "t2"), run("A", "t1", { a: 1 })])!
    expect(ok).toMatchObject({ activatedRuns: 2, bRuns: 3, total: 5, ok: true, armAActivatedRuns: 1 })
    expect(ok.byTask).toEqual({ t1: { runs: 1, activated: 1 }, t2: { runs: 2, activated: 1 } })
    expect(applyActivationGate({ id: "XT", status: "принято" }, ok)).toMatchObject({ status: "принято", activation: { ok: true } })
  })
  it("ранняя остановка: первые N измеренных прогонов B без активации; одна активация — продолжаем", () => {
    const silent = Array.from({ length: ACTIVATION_PROBE_RUNS }, (_, i) => run("B", `t${i}`))
    expect(activationProbeFailed(exp, silent.slice(1))).toBe(false)
    expect(activationProbeFailed(exp, silent)).toBe(true)
    expect(activationProbeFailed(exp, [...silent.slice(1), run("B", "tx", { a: 1 })])).toBe(false)
    expect(activationProbeFailed({ id: "X1" }, silent)).toBe(false)
  })
})
