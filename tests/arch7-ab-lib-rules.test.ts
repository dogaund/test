/**
 * S21, РП-1.5–1.19: юнит-тесты новых правил измерительного стенда
 * (scripts/arch7-ab-lib.mjs). Каждый тест привязан к дефекту аудита:
 *  - Д5 nonInferiorityDecision — «long-1 не хуже Q» не должно требовать
 *    строгого улучшения (в s20 кодировалось percent:0 через economyDecision);
 *  - Д7 budgetLoopGuardIndex — гард петлей, а не шума (успешная B и ранний
 *    провал A не считаются «петлёй B»);
 *  - Д17 tokensPerSolved + hierarchicalBootstrap + aaCalibration;
 *  - Д18 CMH-гард качества — A/A при p=0,5 и 3 повторах даёт ложную
 *    регрессию ≤ 10 % (в s20 ≈ 70 %);
 *  - Д19 plannedPower — мощность при истинном −30 % ≥ 0,8 при nMax.
 */
import { describe, it, expect } from "vitest"
import {
  economyDecision, nonInferiorityDecision, qualityNonRegression, budgetLoopGuardIndex,
  tokensPerSolvedAndPerRun, hierarchicalBootstrap, aaCalibration, plannedPower, mulberry32,
  classifyRun, isMeasurementRun, continuationCacheStats, decideExperiment, EXPERIMENTS,
} from "../scripts/arch7-ab-lib.mjs"

describe("S21 Д11/Д19: economyDecision — reasonCode и трёхзначное решение", () => {
  const rng = mulberry32(42)
  it("принято: медиана в пороге и верх CI < 0", () => {
    const d = economyDecision([-30, -25, -35, -20, -28, -33], -15, { rng: mulberry32(1) })
    expect(d.status).toBe("принято")
    expect(d.reasonCode).toBe("accepted")
  })
  it("inconclusive-ci: медиана в пороге, CI пересекает 0 → «нужно больше данных» (в s20 → удалено)", () => {
    // медиана −18 (в пороге −15), но разброс [−45…+30] — CI пересекает 0:
    // удаление запрещено, добавляются повторы (Д19)
    const d = economyDecision([-45, 30, -35, 25, -18, -40, 15, -20, -22], -15, { rng: mulberry32(2) })
    expect(d.status).toBe("нужно больше данных")
    expect(d.reasonCode).toBe("inconclusive-ci")
  })
  it("harmful: значимо дороже (низ CI > 0) — ветка достижима (ревизия №2)", () => {
    const d = economyDecision([30, 25, 35, 20, 40, 28], -15, { rng: mulberry32(3) })
    expect(d.status).toBe("удалено")
    expect(d.reasonCode).toBe("harmful")
  })
  it("no-gain: весь CI выше порога, но не доказан вред (ревизия №2)", () => {
    const d = economyDecision([-5, 0, -8, 3, -2, -6, -4, 1], -15, { rng: mulberry32(3) })
    expect(d.status).toBe("удалено")
    expect(d.reasonCode).toBe("no-gain")
  })
  it("CI перекрывает порог и 0, медиана хуже порога → inconclusive, а не удалено (ревизия №2: fallback)", () => {
    const d = economyDecision([-40, 30, -35, 25, -5, 10, -30, 20], -15, { rng: mulberry32(3) })
    expect(d.boot?.lower).toBeLessThan(-15)
    expect(d.boot?.upper).toBeGreaterThan(0)
    expect(d.reasonCode).toBe("inconclusive-ci")
    expect(d.status).toBe("нужно больше данных")
  })
  it("insufficient-pairs: < minTasks задач", () => {
    const d = economyDecision([-30, -20], -15, {})
    expect(d.status).toBe("нужно больше данных")
    expect(d.reasonCode).toBe("insufficient-pairs")
  })
  it("детерминизм бутстрепа: тот же seed → те же границы (Д10: в s20 rng=Math.random, CI невоспроизводим)", () => {
    const p = [-30, -25, -35, -20, -28, -33, -22, -31]
    const a = economyDecision(p, -15, { rng: mulberry32(7) })
    const b = economyDecision(p, -15, { rng: mulberry32(7) })
    expect(a.boot?.lower).toBe(b.boot?.lower)
    expect(a.boot?.upper).toBe(b.boot?.upper)
  })
})

describe("S21 Д5: nonInferiorityDecision — не-ухудшение с допуском", () => {
  it("принято: верх CI ≤ margin (+5 %), даже без улучшения", () => {
    // медиана ≈ +2 %, все разности в [-3, +7] — не хуже с допуском
    const d = nonInferiorityDecision([1, 2, 3, 2, 1, 2], 5, { rng: mulberry32(11) })
    expect(d.status).toBe("принято")
  })
  it("no-gain: медиана хуже margin", () => {
    const d = nonInferiorityDecision([9, 10, 8, 11, 9, 10], 5, { rng: mulberry32(12) })
    expect(d.status).toBe("удалено")
    expect(d.reasonCode).toBe("no-gain")
  })
  it("по одной задаче: n = валидные повторы, минимум 5 (s20 мерял long-1 одной задачей с minTasks:1)", () => {
    const d1 = nonInferiorityDecision([2, 1, 3], 5, {})
    expect(d1.reasonCode).toBe("insufficient-pairs")
    const d2 = nonInferiorityDecision([1, 2, 1, 2, 1], 5, { rng: mulberry32(13) })
    expect(d2.status).toBe("принято")
  })
})

describe("S21 Д7: budgetLoopGuardIndex — 4 сценария ТЗ §2.7", () => {
  const pair = (aIn: number, bIn: number, bOk: boolean, bEnd = "", aOk = true, aIter = 10, bIter = 10) =>
    ({ a: { in: aIn, iter: aIter, ok: aOk, end: "" }, b: { in: bIn, iter: bIter, ok: bOk, end: bEnd } })
  it("сценарий 1: петля B ×3 (B не решила, вход ×3) → стоп", () => {
    const idx = budgetLoopGuardIndex([pair(100, 300, false), pair(100, 350, false, "loop-guard"), pair(100, 320, false, "iteration-limit")])
    expect(idx).toBe(2)
  })
  it("сценарий 2: B успешна ×3 при 3-кратном входе → НЕ стоп (в s20: X11 short-2 r2 — промах кэша заместителя)", () => {
    const idx = budgetLoopGuardIndex([pair(35371, 32322, true), pair(100, 300, true), pair(100, 350, true)])
    expect(idx).toBeNull()
  })
  it("сценарий 3: A провалилась рано ×3, B решила → НЕ стоп (в s20: X10/X9a/X3 считали это «B дороже в 2 раза»)", () => {
    const idx = budgetLoopGuardIndex([pair(1000, 3000, true, "", false), pair(1000, 3200, true, "", false), pair(1000, 3500, true, "", false)])
    expect(idx).toBeNull()
  })
  it("сценарий 4: смесь (петля, успех, петля, успех, петля) → НЕ стоп (нет 3 подряд)", () => {
    const idx = budgetLoopGuardIndex([pair(100, 300, false), pair(100, 120, true), pair(100, 310, false), pair(100, 130, true), pair(100, 320, false)])
    expect(idx).toBeNull()
  })
  it("успешная B с endReason=budget всё же петля (цензурирована лимитом)", () => {
    const idx = budgetLoopGuardIndex([pair(100, 300, true, "budget"), pair(100, 320, true, "budget"), pair(100, 350, true, "budget")])
    expect(idx).toBe(2)
  })
})

describe("S21 Д17: tokensPerSolved — по всем прогонам, не только успешным", () => {
  const run = (success: boolean, tokens: number, failureClass = "model") => ({ success, failureClass, metrics: { inputTokens: tokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } })
  it("дешёвые провалы B штрафуются (в s20 сравнивались только успешные повторы)", () => {
    // A: 3 прогона по 100, все успешны → 100/решённую
    const a = tokensPerSolvedAndPerRun([run(true, 100), run(true, 100), run(true, 100)], {} as never) // contract-cast: минимальный двойник для юнит-теста правил стенда (S21)
    // B: 1 успех по 300 + 2 дешёвых провала по 10 → 320/решённую
    const b = tokensPerSolvedAndPerRun([run(true, 300), run(false, 10), run(false, 10)], {} as never) // contract-cast: минимальный двойник для юнит-теста правил стенда (S21)
    expect(a.tokensPerSolved).toBe(100)
    expect(b.tokensPerSolved).toBe(320)
    expect(b.tokensPerSolved ?? 0).toBeGreaterThan(a.tokensPerSolved ?? 0) // honest: B дороже на решённую
  })
  it("infra-прогоны исключаются из обоих счётчиков (Д12)", () => {
    const r = tokensPerSolvedAndPerRun([run(true, 100), run(false, 999, "infra")], {} as never) // contract-cast: минимальный двойник для юнит-теста правил стенда (S21)
    expect(r.tokensPerSolved).toBe(100)
    expect(r.tokensPerRun).toBe(100)
    expect(r.validRuns).toBe(1)
  })
})

describe("S21 Д17: hierarchicalBootstrap — две ступени (задачи → повторы)", () => {
  it("учитывает внутризадачный разброс: широкий CI при большой дисперсии повторов", () => {
    const tasks = [
      { task: "t1", percents: [-80, 60, -50, 70] },
      { task: "t2", percents: [-60, 50, -70, 40] },
      { task: "t3", percents: [55, -45, 65, -35] },
    ]
    const boot = hierarchicalBootstrap(tasks, { resamples: 800, rng: mulberry32(21) })
    expect(boot.lower).not.toBeNull()
    expect(boot.upper).not.toBeNull()
    expect(boot.upper - boot.lower).toBeGreaterThan(20) // CI честно широк
  })
  it("детерминизм: тот же seed — те же границы (Д10)", () => {
    const tasks = [{ task: "t1", percents: [-10, -20, -5] }, { task: "t2", percents: [-15, -8, -25] }]
    const a = hierarchicalBootstrap(tasks, { resamples: 400, rng: mulberry32(5) })
    const b = hierarchicalBootstrap(tasks, { resamples: 400, rng: mulberry32(5) })
    expect(a).toEqual(b)
  })
})

describe("S21 Д18: CMH-гард качества — ложная тревога ≤ 10 % на A/A", () => {
  it("A/A при p=0,5 и 3 повторах: 1000 симуляций → ложных регрессий ≤ 10 % (в s20 ≈ 70 %)", () => {
    const rng = mulberry32(2024)
    let falseAlarms = 0
    const SIMS = 1000, TASKS = 10, REPS = 3
    for (let s = 0; s < SIMS; s++) {
      const solvedA: Record<string, number> = {}, solvedB: Record<string, number> = {}
      for (let t = 0; t < TASKS; t++) {
        solvedA[`t${t}`] = 0; solvedB[`t${t}`] = 0
        for (let r = 0; r < REPS; r++) {
          if (rng() < 0.5) solvedA[`t${t}`]++
          if (rng() < 0.5) solvedB[`t${t}`]++
        }
      }
      const q = qualityNonRegression(solvedA, solvedB, TASKS, { reps: REPS })
      if (!q.ok) falseAlarms++
    }
    const rate = falseAlarms / SIMS
    expect(rate).toBeLessThanOrEqual(0.10)
  })
  it("настоящая регрессия (B хуже на 40 п.п.) ловится", () => {
    const solvedA: Record<string, number> = {}, solvedB: Record<string, number> = {}
    for (let t = 0; t < 10; t++) { solvedA[`t${t}`] = 3; solvedB[`t${t}`] = t < 2 ? 0 : 1 }
    const q = qualityNonRegression(solvedA, solvedB, 10, { reps: 3 })
    expect(q.ok).toBe(false)
    expect(q.regression).toBe(true)
  })
  it("«катастрофа 0/3» при reps<10 — только флаг, не вердикт", () => {
    const solvedA: Record<string, number> = { t1: 3, t2: 3 }, solvedB: Record<string, number> = { t1: 0, t2: 3 }
    const q = qualityNonRegression(solvedA, solvedB, 2, { reps: 3 })
    expect(q.catastrophic).toEqual(["t1"])
    expect(q.ok).toBe(true) // CMH не подтвердил регрессию — флаг, не вердикт
  })
})

describe("S21 Д17: aaCalibration — A/A-калибровка X0", () => {
  it("частые «значимые» разности при нулевом эффекте → fail (rule-uncalibrated)", () => {
    // разброс A/A порядка X0 (sdLog ≈ 0,6–0,9): перцентильный бутстреп на 4–10 задачах
    // даёт ложные «принято»/«harmful» заметно чаще 10 %
    const percents = Array.from({ length: 20 }, (_, i) => [-45, -30, -10, 5, 20, 50, 80, -20, 10, -35][i % 10])
    const cal = aaCalibration(percents, { rng: mulberry32(11), resamples: 400, nTasks: 4 })
    expect(cal.pass).toBe(false)
    // ревизия №2: FP — частота ложных вердиктов правила на A/A-ресэмплах, а не доля |Δ| > 15 %
    expect(cal.aaFalsePositiveRateEconomy).toBeGreaterThan(0.1)
  })
  it("шум в пределах порога → pass", () => {
    const percents = Array.from({ length: 100 }, (_, i) => ((i * 37) % 11) - 5)
    const cal = aaCalibration(percents, { rng: mulberry32(12), resamples: 400 })
    expect(cal.pass).toBe(true)
    expect(cal.aaFalsePositiveRateEconomy).toBeLessThanOrEqual(0.1)
  })
})

describe("S21 Д19: plannedPower — предрегистрация мощности", () => {
  it("истинный −30 % при низкой дисперсии: мощность ≥ 0,8", () => {
    const power = plannedPower(-30, -15, 0.15, { nTasks: 10, reps: 3, resamples: 300, rng: mulberry32(31) })
    expect(power).toBeGreaterThanOrEqual(0.8)
  })
  it("истинный −15 % (= порог) при дисперсии s20 (sdLog≈0,54): мощность мала — underpowered честно виден", () => {
    const power = plannedPower(-15, -15, 0.54, { nTasks: 10, reps: 3, resamples: 200, rng: mulberry32(32) })
    // Д19: при истинной экономии, равной порогу, правило принимает не чаще ⅓ —
    // именно поэтому S21 требует последовательное добавление повторов до nMax
    expect(power).toBeLessThan(0.5)
  })
})

describe("S21 Д7 (уточнение живого прогона): одна тяжёлая пара ≠ серия", () => {
  it("guard требует ТРИ РАЗНЫЕ пары подряд; одиночное 11-кратное превышение при провале B не стопает эксперимент", () => {
    // живой случай X0-смоука: stress-2 B 1.2M входа vs A 108K, B провалена.
    // Инкрементная проверка s21 ранее утраивала пару ([p,p,p]) — streak 3 от
    // ОДНОЙ пары. Скользящее окно последних 3 РАЗНЫХ пар этого не делает.
    const heavy = { a: { in: 108943, iter: 21, ok: true, end: "final" }, b: { in: 1203913, iter: 30, ok: false, end: "final" } }
    const light = { a: { in: 23267, iter: 8, ok: true, end: "iteration-limit" }, b: { in: 17722, iter: 8, ok: false, end: "iteration-limit" } }
    const light2 = { a: { in: 347722, iter: 25, ok: true, end: "final" }, b: { in: 180075, iter: 20, ok: true, end: "final" } }
    expect(budgetLoopGuardIndex([light, light2, heavy])).toBeNull()
    // а три настоящие петли подряд — стоп
    expect(budgetLoopGuardIndex([heavy, heavy, heavy])).toBe(2)
  })
})

describe("Ревизия №1/№7: classifyRun", () => {
  it("успех — только по verify, независимо от отретраенной ошибки", () => {
    expect(classifyRun({ success: true, truncated: false })).toBe("ok")
  })
  it("обрыв финального хода — infra (цензура), а не провал модели", () => {
    expect(classifyRun({ success: false, truncated: true })).toBe("infra")
  })
  it("рекурсия стенда — harness", () => {
    expect(classifyRun({ success: false, harnessBug: true, truncated: true })).toBe("harness")
  })
  it("штатный ход, verify не прошёл — model", () => {
    expect(classifyRun({ success: false })).toBe("model")
  })
  it("таймаут и нет метрик имеют приоритет", () => {
    expect(classifyRun({ timedOut: true, success: true })).toBe("timeout")
    expect(classifyRun({ noMetrics: true })).toBe("infra")
  })
  it("isMeasurementRun: infra/timeout/harness/config не входят в метрику", () => {
    for (const c of ["infra", "timeout", "harness", "config"]) expect(isMeasurementRun({ failureClass: c })).toBe(false)
    for (const c of ["ok", "model"]) expect(isMeasurementRun({ failureClass: c })).toBe(true)
  })
})

describe("Ревизия №4/№5: X8 — пул продолжений по обеим рукам", () => {
  const cont = (input: number, cacheRead: number) => ({ kind: "auto-continuation", providerId: "dahl", input, cacheRead, cacheWrite: 0 })
  const run = (task: string, arm: string, rate: number, n = 5) => ({ task, arm, rep: 0, failureClass: "ok", success: true, metrics: { requestUsage: Array.from({ length: n }, () => cont(1000, 1000 * rate)) } })
  const x8 = EXPERIMENTS.find((e: { id: string }) => e.id === "X8")
  const ctxOf = (runs: unknown[]) => ({ medianA: {}, medianB: {}, solvedByTaskA: {}, solvedByTaskB: {}, totalTasks: 0, extra: { continuationCache: continuationCacheStats(runs, { rng: mulberry32(5) }) } })
  it("пул взвешен по токенам: Σ cacheRead / Σ input", () => {
    const stats = continuationCacheStats([run("t1", "B", 1, 1), { ...run("t1", "B", 0, 1), metrics: { requestUsage: [cont(3000, 0)] } }])
    expect(stats.B.rate).toBeCloseTo(0.25)
  })
  it("одного продолжения недостаточно для вердикта (no-continuations)", () => {
    const d = decideExperiment(x8, ctxOf([run("t1", "B", 1, 1), run("t1", "A", 1, 1)]))
    expect(d.status).toBe("нужно больше данных")
    expect(d.reasonCode).toBe("no-continuations")
  })
  it("B высоко, но и A так же высоко — не «принято» (свойство провайдера, не методики)", () => {
    const runs = ["t1", "t2", "t3", "t4", "t5"].flatMap(t => [run(t, "A", 0.95), run(t, "B", 0.95)])
    expect(decideExperiment(x8, ctxOf(runs)).status).not.toBe("принято")
  })
  it("B ≥ порога и прирост над A по задачам — принято", () => {
    const runs = ["t1", "t2", "t3", "t4", "t5"].flatMap((t, i) => [run(t, "A", 0.3 + i * 0.05), run(t, "B", 0.95)])
    expect(decideExperiment(x8, ctxOf(runs)).status).toBe("принято")
  })
  it("infra-прогоны в пул не входят", () => {
    const stats = continuationCacheStats([{ ...run("t1", "B", 1), failureClass: "infra" }])
    expect(stats.B.requests).toBe(0)
  })
})
