/**
 * Регрессия klio 2026-12-05 (X13 relevance-retrieval, X15 merge-repeat-reads — X15 удалён 2026-12-05):
 *  1. X13 остановился decision-early-stop на интериме «принято» (строгий 97.5 %),
 *     а финальный гейт понизил вердикт до «нужно больше данных» rule-uncalibrated
 *     (X0 klio: FP 12.8 % > 10 %). Стоп без решения обрывал добор повторов.
 *     Теперь интерим проходит тот же гейт калибровки.
 *  2. Гейт считал FP по X0 (15 задач × 1 пара), а применял к 10 задачам × k
 *     повторов — калибровка пересчитывается под задачи×повторы эксперимента.
 *  3. Добор повторов (AB_REPS): готовый result.json переоткрывается --resume,
 *     только если слотов меньше и стоп не окончательный (иначе цепочка зациклится).
 */
import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import path from "node:path"
import { aaCalibration, calibrationGateDecision, repsTopUpNeeded, mulberry32 } from "../scripts/arch7-ab-lib.mjs"

const root = path.resolve(__dirname, "..")
const runsFor = (tasks: string[], reps: number) =>
  tasks.flatMap(task => Array.from({ length: reps }, (_, rep) => ["A", "B"].map(arm => ({ task, arm, rep, failureClass: "ok", success: true, metrics: {} }))).flat())
const tasks10 = Array.from({ length: 10 }, (_, i) => `t${i}`)
const accepted = { id: "X13", methodology: "m", status: "принято", economy: { usedTasks: tasks10 } }

describe("ab klio 2026-12-05: добор повторов", () => {
  it("repsTopUpNeeded: недобор → reopen; полный набор → keep", () => {
    const res = { decision: { status: "нужно больше данных" }, stoppedEarly: null }
    expect(repsTopUpNeeded(res, runsFor(tasks10, 3), 9)).toBe(true)
    expect(repsTopUpNeeded(res, runsFor(tasks10, 9), 9)).toBe(false)
    expect(repsTopUpNeeded(res, runsFor(tasks10, 3), "")).toBe(false)
  })
  it("repsTopUpNeeded: decision-early-stop + rule-uncalibrated переоткрывается, окончательные стопы — нет", () => {
    const uncal = { decision: { reasonCode: "rule-uncalibrated" }, stoppedEarly: { reason: "decision-early-stop" } }
    expect(repsTopUpNeeded(uncal, runsFor(tasks10, 2), 9)).toBe(true)
    const final = { decision: { status: "принято", reasonCode: null }, stoppedEarly: { reason: "decision-early-stop" } }
    expect(repsTopUpNeeded(final, runsFor(tasks10, 2), 9)).toBe(false)
    for (const reason of ["budget-loop-guard", "config-invalid"])
      expect(repsTopUpNeeded({ decision: {}, stoppedEarly: { reason } }, runsFor(tasks10, 2), 9)).toBe(false)
  })
  it("aaCalibration: perTaskReps по умолчанию 1 — прежняя запись X0 не меняется", () => {
    const p = Array.from({ length: 40 }, (_, i) => [-45, -30, -10, 5, 20, 50, 80, -20, 10, -35][i % 10])
    const a = aaCalibration(p, { rng: mulberry32(3), resamples: 200, nTasks: 10 })
    const b = aaCalibration(p, { rng: mulberry32(3), resamples: 200, nTasks: 10, perTaskReps: 1 })
    expect(a.aaFalsePositiveRateEconomy).toBe(b.aaFalsePositiveRateEconomy)
    expect(a.perTaskReps).toBe(1)
  })
  it("calibrationGateDecision: шумный A/A → rule-uncalibrated с пересчётом под задачи×повторы", () => {
    const noisy = Array.from({ length: 75 }, (_, i) => [-45, -30, -10, 5, 20, 50, 80, -20, 10, -35][i % 10])
    // правило v1 (90 %) — шумный A/A не калибруется; правило v2 (95 %, текущее) на тех же парах — калибруется
    const d = calibrationGateDecision({ experimentId: "X13", decision: { ...accepted, ruleVersion: 1 }, x0PairedPercents: noisy, expRuns: runsFor(tasks10, 3), rng: mulberry32(1) })
    expect(d.reasonCode).toBe("rule-uncalibrated")
    expect(d.uncalibratedDecision.status).toBe("принято")
    expect(d.calibrationTried.sampleSize).toBe(10)
    expect(d.calibrationTried.perTaskReps).toBe(3)
    expect(d.calibrationTried.ruleVersion).toBe(1)
    const d2 = calibrationGateDecision({ experimentId: "X13", decision: accepted, x0PairedPercents: noisy, expRuns: runsFor(tasks10, 3), rng: mulberry32(1) })
    expect(d2.status).toBe("принято")
    expect(d2.calibration.ruleVersion).toBe(2)
    expect(d2.calibration.aaFalsePositiveRateEconomy).toBeLessThan(d.calibrationTried.aaFalsePositiveRateEconomy)
  })
  it("calibrationGateDecision: без пар X0 — прежний pass из X0.result.json", () => {
    const ok = { aaCalibration: { pass: true, ruleVersion: 2, perThreshold: {}, aaFalsePositiveRateEconomy: 0.05 } }
    expect(calibrationGateDecision({ experimentId: "X13", decision: accepted, x0Result: ok }).status).toBe("принято")
    // запись X0 без ruleVersion — правило v1: решению v2 она не годится (калибровка тем же правилом, что решение)
    const okV1 = { aaCalibration: { pass: true, perThreshold: {}, aaFalsePositiveRateEconomy: 0.05 } }
    expect(calibrationGateDecision({ experimentId: "X13", decision: accepted, x0Result: okV1 }).reasonCode).toBe("rule-uncalibrated")
    expect(calibrationGateDecision({ experimentId: "X13", decision: { ...accepted, ruleVersion: 1 }, x0Result: okV1 }).status).toBe("принято")
    const bad = { aaCalibration: { pass: false, perThreshold: {}, aaFalsePositiveRateEconomy: 0.128 } }
    expect(calibrationGateDecision({ experimentId: "X13", decision: accepted, x0Result: bad }).reasonCode).toBe("rule-uncalibrated")
    expect(calibrationGateDecision({ experimentId: "X13", decision: { status: "нужно больше данных" }, x0Result: bad }).status).toBe("нужно больше данных")
  })
  it("интерим-стоп проходит гейт калибровки (стоп на неоткалиброванном вердикте снят)", () => {
    const src = readFileSync(path.join(root, "scripts/arch7-live-ab.mjs"), "utf8")
    const body = src.slice(src.indexOf("function interimDecisionStop("), src.indexOf("async function runLiveExperiment("))
    expect(body).toMatch(/applyCalibrationGate\(experiment\.id, decision, runs, providers\)/)
    expect(body).toMatch(/rule-uncalibrated[\s\S]*stop = false/)
  })
  it("очередь: --reps только основному прогону, не смоуку health-gate", () => {
    const q = readFileSync(path.join(root, "scripts/ci-ab-queue-dahl.sh"), "utf8")
    const gate = q.slice(q.indexOf("health_gate () {"), q.indexOf("run_exp () {"))
    expect(gate).not.toMatch(/reps/)
    expect(q).toMatch(/--early-stop \\\n\s+\$extra \$reps_arg \$cal --resume/)
    expect(q).toMatch(/ab-reps-reopen\.mjs/)
  })
  it("workflow ab-klio-matrix: input reps → AB_REPS и в следующее звено", () => {
    const w = readFileSync(path.join(root, ".github/workflows/ab-klio-matrix.yml"), "utf8")
    expect(w).toMatch(/\n      reps:\n/)
    expect(w).toMatch(/AB_REPS: \$\{\{ inputs\.reps \}\}/)
    expect(w).toMatch(/-f reps="\$\{\{ inputs\.reps \}\}"/)
  })
})
