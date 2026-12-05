/**
 * 2026-12-05: правило решения v2 — бутстреп 95 % двусторонний (2,5 % / 97,5 %)
 * вместо 90 % (5 % / 95 %), одинаково для решений, интерима, A/A-калибровки X0
 * и гейта калибровки. Порог допуска A/A-FP (10 %) не меняется.
 */
import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import path from "node:path"
import {
  DECISION_RULES, DECISION_RULE_VERSION, decisionRule, decisionCI, economyDecision, nonInferiorityDecision,
  aaCalibration, calibrationGateDecision, decideExperiment, continuationCacheStats, droppedExperimentReason,
  EXPERIMENTS, mulberry32,
} from "../scripts/arch7-ab-lib.mjs"

const root = path.resolve(__dirname, "..")

/** Синтетический A/A: лог-нормальный шум с тяжёлым хвостом, истинный эффект 0. */
function syntheticAA(n: number, seed: number, sdLog = 0.45) {
  const rng = mulberry32(seed)
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    // Бокс–Мюллер + редкие выбросы (как у живых A/A-пар)
    const z = Math.sqrt(-2 * Math.log(rng() || 1e-12)) * Math.cos(2 * Math.PI * rng())
    const tail = rng() < 0.1 ? 2.5 : 1
    out.push((Math.exp(sdLog * tail * z) - 1) * 100)
  }
  return out
}

describe("правило решения v2 (95 % двусторонний)", () => {
  it("текущая версия — 2, границы 2.5 %/97.5 %; v1 — 5 %/95 %; неизвестная версия — ошибка", () => {
    expect(DECISION_RULE_VERSION).toBe(2)
    expect(decisionRule()).toMatchObject({ version: 2, lowerP: 0.025, upperP: 0.975 })
    expect(DECISION_RULES[1]).toMatchObject({ lowerP: 0.05, upperP: 0.95 })
    // интерим v2 совпадает с финалом (инвариант «интерим-стоп ⇒ тот же финальный статус»)
    expect(decisionRule(2).interimLowerP).toBe(decisionRule(2).lowerP)
    expect(decisionRule(2).interimUpperP).toBe(decisionRule(2).upperP)
    expect(() => decisionRule(3)).toThrow(/версия правила/)
  })

  it("интервал v2 шире v1 на тех же ресэмплах (тот же seed)", () => {
    const diffs = [-30, -12, -8, -5, 3, -20, -2, 10, -15, -6]
    const v1 = decisionCI(diffs, { ruleVersion: 1, rng: mulberry32(11) })
    const v2 = decisionCI(diffs, { ruleVersion: 2, rng: mulberry32(11) })
    expect(v2.lower).toBeLessThanOrEqual(v1.lower)
    expect(v2.upper).toBeGreaterThanOrEqual(v1.upper)
    expect(v2.ruleVersion).toBe(2)
  })

  it("economyDecision / nonInferiorityDecision по умолчанию — v2 и пишут ruleVersion", () => {
    const diffs = [-30, -12, -8, -5, 3, -20, -2, 10, -15, -6]
    const e = economyDecision(diffs, -5, { rng: mulberry32(3) })
    expect(e.ruleVersion).toBe(2)
    expect(e.boot).toMatchObject({ lowerP: 0.025, upperP: 0.975 })
    const n = nonInferiorityDecision(diffs, 5, { rng: mulberry32(3) })
    expect(n.ruleVersion).toBe(2)
    expect(n.boot).toMatchObject({ lowerP: 0.025, upperP: 0.975 })
    // v1 воспроизводим (пересчёт «до»)
    expect(economyDecision(diffs, -5, { rng: mulberry32(3), ruleVersion: 1 }).boot).toMatchObject({ lowerP: 0.05, upperP: 0.95 })
  })

  it("интерим v2 = финал v2: интерим-стоп ⇒ тот же статус на тех же данных", () => {
    for (let s = 1; s <= 40; s++) {
      const diffs = syntheticAA(10, s).map(p => p - 12)
      const fin = economyDecision(diffs, -5, { rng: mulberry32(s) })
      const inter = economyDecision(diffs, -5, { rng: mulberry32(s), interimStrict: true })
      expect(inter.status).toBe(fin.status)
      expect(inter.reasonCode).toBe(fin.reasonCode)
    }
  })

  it("синтетический A/A: доля ложных вердиктов при 95 % ниже, чем при 90 %", () => {
    let fp1 = 0, fp2 = 0
    for (const seed of [101, 202, 303]) {
      const pool = syntheticAA(75, seed)
      const c1 = aaCalibration(pool, { nTasks: 10, resamples: 300, rng: mulberry32(seed), ruleVersion: 1 })
      const c2 = aaCalibration(pool, { nTasks: 10, resamples: 300, rng: mulberry32(seed), ruleVersion: 2 })
      expect(c1.ruleVersion).toBe(1)
      expect(c2.ruleVersion).toBe(2)
      expect(c2.maxFalseRate).toBe(0.10) // порог допуска не меняется
      expect(c2.aaFalsePositiveRateEconomy).toBeLessThan(c1.aaFalsePositiveRateEconomy)
      fp1 += c1.aaFalsePositiveRateEconomy; fp2 += c2.aaFalsePositiveRateEconomy
    }
    expect(fp2).toBeLessThan(fp1)
  })

  it("калибровка использует то же правило, что решение: по умолчанию v2; гейт считает A/A версией решения", () => {
    const pool = syntheticAA(75, 7)
    expect(aaCalibration(pool, { nTasks: 10, resamples: 100, rng: mulberry32(1) }).ruleVersion).toBe(DECISION_RULE_VERSION)
    const tasks = Array.from({ length: 10 }, (_, i) => `t${i}`)
    const runs = tasks.flatMap(task => [0, 1, 2].flatMap(rep => ["A", "B"].map(arm => ({ task, arm, rep, failureClass: "ok", success: true, metrics: {} }))))
    const accepted = { id: "X13", methodology: "m", status: "принято", economy: { usedTasks: tasks } }
    for (const rv of [1, 2]) {
      const d = calibrationGateDecision({ experimentId: "X13", decision: { ...accepted, ruleVersion: rv }, x0PairedPercents: pool, expRuns: runs, rng: mulberry32(9) })
      const cal = d.calibration ?? d.calibrationTried
      expect(cal.ruleVersion).toBe(rv)
      // тот же FP, что прямой aaCalibration той же версией с тем же rng
      const direct = aaCalibration(pool, { nTasks: 10, perTaskReps: 3, reps: 3, resamples: 1000, rng: mulberry32(9), ruleVersion: rv })
      expect(cal.aaFalsePositiveRateEconomy).toBe(direct.aaFalsePositiveRateEconomy)
    }
    // записанная калибровка другой версии решению не годится
    const v1Record = { aaCalibration: { pass: true, ruleVersion: 1, perThreshold: {}, aaFalsePositiveRateEconomy: 0.05 } }
    expect(calibrationGateDecision({ experimentId: "X13", decision: accepted, x0Result: v1Record }).reasonCode).toBe("rule-uncalibrated")
  })

  it("decideExperiment и CI X8 несут версию правила", () => {
    const x5 = EXPERIMENTS.find(e => e.id === "X13")!
    const tasks = Array.from({ length: 10 }, (_, i) => `t${i}`)
    const ctx = { medianA: Object.fromEntries(tasks.map(t => [t, 1000])), medianB: Object.fromEntries(tasks.map((t, i) => [t, 800 + i * 10])), solvedByTaskA: Object.fromEntries(tasks.map(t => [t, 3])), solvedByTaskB: Object.fromEntries(tasks.map(t => [t, 3])), totalTasks: 10, resamples: 2000, rng: mulberry32(1), extra: {} }
    const d = decideExperiment(x5, ctx)
    expect(d.ruleVersion).toBe(2)
    expect(decideExperiment(x5, { ...ctx, rng: mulberry32(1), ruleVersion: 1 }).ruleVersion).toBe(1)
    expect(continuationCacheStats([]).ruleVersion).toBe(2)
  })

  it("живой стенд пишет ruleVersion в result.json и пересчёт считает X0-калибровку и гейт", () => {
    const src = readFileSync(path.join(root, "scripts/arch7-live-ab.mjs"), "utf8")
    expect(src).toMatch(/const RULE_VERSION = decisionRule\(option\("--rule-version"/)
    expect(src).toMatch(/return \{ \.\.\.RULE_META, experiment, decision, runs, stoppedEarly/)
    const rc = src.slice(src.indexOf("async function recomputeExperiment("), src.indexOf("async function main("))
    expect(rc).toMatch(/aaCalibration\(percentsByPair[^\n]*ruleVersion: RULE_VERSION/)
    expect(rc).toMatch(/applyCalibrationGate\(experimentId, decideExperiment\(experiment, ctx\), runs, providers\)/)
  })
})

describe("X6 возвращён в замер, X5/X15/X16 удалены, X11 в очереди dahl", () => {
  it("X6 не снят; X5/X15/X16 — removed с причиной; прочие не сняты", () => {
    expect(droppedExperimentReason("X6")).toBeNull()
    for (const id of ["X5", "X15", "X16"]) expect(droppedExperimentReason(id)).toMatch(/удал/i)
    for (const e of EXPERIMENTS.filter(x => !["X5", "X15", "X16"].includes(x.id))) expect(droppedExperimentReason(e.id)).toBeNull()
    const src = readFileSync(path.join(root, "scripts/arch7-live-ab.mjs"), "utf8")
    expect(src).toMatch(/droppedExperimentReason\(experimentId\)[\s\S]*--allow-dropped/)
    const w = readFileSync(path.join(root, ".github/workflows/ab-klio-matrix.yml"), "utf8")
    expect(w).not.toMatch(/default: '\[[^\]]*"X6"/)
    expect(w).not.toMatch(/default: '\[[^\]]*"X5"/)
  })
  it("ab-dahl: X11 после X9-phase-checkpoint", () => {
    const w = readFileSync(path.join(root, ".github/workflows/ab-dahl.yml"), "utf8")
    expect(w).toMatch(/AB_QUEUE: "X0 X7 X12 X9-phase-checkpoint X11"/)
  })
})
