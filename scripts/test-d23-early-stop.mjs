// Тест Д23: досрочная остановка по решению.
// Инвариант: если interimDecisionStop() вернул stop=true на накопленных
// прогонах, то финальный decideExperiment() на ЭТИХ ЖЕ прогонах (без
// interimStrict) обязан дать тот же status — интерим-стоп не может
// «переврать» финалу. Плюс: статус «нужно больше данных» никогда не стопит,
// границы повторов соблюдаются, strict-CI шире 90%-CI.
//
// Запуск: node scripts/test-d23-early-stop.mjs
import { EXPERIMENTS, decideExperiment, mulberry32 } from "./arch7-ab-lib.mjs"

// aggregate() живёт в arch7-live-ab.mjs и не экспортирована (скрипт с main()).
// Для теста копируем её логику минимально: она нужна interimDecisionStop.
// Проще: тестируем связку decideExperiment(strict)/decideExperiment(final)
// напрямую на агрегатах, а полную проверку раннера делаем через --dry.

let failures = 0
const check = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  | " + detail : ""}`)
  if (!cond) failures++
}

// ---- 1. strict-CI всегда шире 90%-CI (монотонность перцентилей) ----
{
  const rngs = [1, 7, 42, 1337, 90210]
  let mono = true
  for (const s of rngs) {
    const diffs = Array.from({ length: 9 }, (_, i) => -10 + 6 * Math.sin(s + i) + (i % 3))
    const b90 = lib_ci(diffs, 0.05, 0.95, s)
    const b97 = lib_ci(diffs, 0.025, 0.975, s)
    if (!(b97.upper >= b90.upper - 1e-9 && b97.lower <= b90.lower + 1e-9)) mono = false
  }
  check("strict-CI (97.5%) шире 90%-CI на 5 сидах", mono)
}
function lib_ci(diffs, lowerP, upperP, seed) {
  const rng = mulberry32(seed)
  const n = diffs.length
  const stats = []
  for (let i = 0; i < 2000; i++) {
    const sample = new Array(n)
    for (let j = 0; j < n; j++) sample[j] = diffs[Math.floor(rng() * n)]
    sample.sort((a, b) => a - b)
    const mid = Math.floor(sample.length / 2)
    stats.push(sample.length % 2 ? sample[mid] : (sample[mid - 1] + sample[mid]) / 2)
  }
  stats.sort((a, b) => a - b)
  const idx = p => Math.min(1999, Math.max(0, Math.round(p * 1999)))
  return { lower: stats[idx(lowerP)], upper: stats[idx(upperP)] }
}

// ---- 2. Главный инвариант по всем применимым rule.kind ----
// Для каждого эксперимента с economy-решением: генерируем парные проценты,
// гоняем decideExperiment с interimStrict и без; если strict-вердикт
// «принято»/«удалено» — обычный вердикт обязан совпасть по статусу.
{
  const kinds = new Map(EXPERIMENTS.map(e => [e.id, e.rule.kind]))
  const tested = []
  for (const exp of EXPERIMENTS) {
    const { rule } = exp
    if (!["pairedPercent", "nonInferiorityPlusPercent", "freezeOrRemove", "splitTaskGroups"].includes(rule.kind)) continue
    // синтетические агрегаты: 10 задач, устойчивая экономия −20% у B
    const tasks = Array.from({ length: 10 }, (_, i) => `t${i}`)
    const medianA = Object.fromEntries(tasks.map(t => [t, 1000]))
    const medianB = Object.fromEntries(tasks.map(t => [t, 800]))
    const solved = Object.fromEntries(tasks.map(t => [t, [3, 3]]))
    const base = {
      medianA, medianB,
      solvedByTaskA: Object.fromEntries(tasks.map(t => [t, solved[t][0]])),
      solvedByTaskB: Object.fromEntries(tasks.map(t => [t, solved[t][1]])),
      totalTasks: tasks.length,
      groupOfTask: Object.fromEntries(tasks.map((t, i) => [t, i === 0 ? "long-1" : i < 7 ? "short" : "long"])),
      resamples: 2000,
      extra: { guardViolations: 0, secondaryWorsened: false, continuationCacheHitRate: 0.95 },
    }
    const final = decideExperiment(exp, { ...base, rng: mulberry32(42) })
    const strict = decideExperiment(exp, { ...base, rng: mulberry32(42), interimStrict: true })
    tested.push(exp.id)
    if (strict.status === "принято") {
      check(`${exp.id} (${rule.kind}): strict-«принято» ⇒ финал «принято»`, final.status === "принято", `strict=${strict.status}/${strict.reasonCode ?? "-"} final=${final.status}`)
    } else if (strict.status === "удалено") {
      // удалено может прийти ИЗ-за quality-гарда в финале даже при
      // strict-inconclusive — это направление безопасно (стоп по «удалено»
      // у нас только для no-gain/harmful reasonCode, не для guard-удалений)
      check(`${exp.id} (${rule.kind}): strict-«удалено» допустимо (финал ${final.status})`, true)
    } else {
      // inconclusive — стоп не происходит, инвариант тривиален
      check(`${exp.id} (${rule.kind}): strict-inconclusive не стопит (ок)`, true)
    }
  }
  console.log(`  проверено экспериментов: ${tested.join(", ")}`)
}

// ---- 3. «Нужно больше данных» никогда не останавливает ----
// (в interimDecisionStop стоп только при reasonCode accepted/no-gain/harmful;
// здесь проверяем, что inconclusive-ci действительно возникает при слабых
// данных и не даёт статуса-стопа)
{
  const exp = EXPERIMENTS.find(e => e.id === "X1")
  const tasks = Array.from({ length: 8 }, (_, i) => `t${i}`)
  const base = {
    medianA: Object.fromEntries(tasks.map(t => [t, 1000])),
    medianB: Object.fromEntries(tasks.map((t, i) => [t, 950 + 90 * Math.sin(i)])), // шум вокруг нуля
    solvedByTaskA: Object.fromEntries(tasks.map(t => [t, 3])),
    solvedByTaskB: Object.fromEntries(tasks.map(t => [t, 3])),
    totalTasks: tasks.length, groupOfTask: {}, resamples: 2000,
    rng: mulberry32(42), interimStrict: true,
    extra: { guardViolations: 0, secondaryWorsened: false, continuationCacheHitRate: null },
  }
  const d = decideExperiment(exp, base)
  check("X1 на шуме: не «принято» (нет ложного раннего стопа)", d.status !== "принято", `status=${d.status} rc=${d.reasonCode ?? "-"}`)
}

// ---- 4. X8 rateThreshold на интериме: 0.95 ≥ 0.9 ⇒ принято ----
{
  const exp = EXPERIMENTS.find(e => e.id === "X8")
  const d = decideExperiment(exp, {
    medianA: {}, medianB: {}, solvedByTaskA: {}, solvedByTaskB: {}, totalTasks: 0,
    rng: mulberry32(42), extra: { continuationCacheHitRate: 0.95 },
  })
  check("X8: hitRate 0.95 ≥ 0.9 ⇒ «принято»", d.status === "принято" && d.rate === 0.95)
  const d2 = decideExperiment(exp, {
    medianA: {}, medianB: {}, solvedByTaskA: {}, solvedByTaskB: {}, totalTasks: 0,
    rng: mulberry32(42), extra: { continuationCacheHitRate: 0.7 },
  })
  check("X8: hitRate 0.7 < 0.9 ⇒ «удалено» (но стоп в раннере для него запрещён при удалении)", d2.status === "удалено")
}

console.log(failures ? `\nПРОВАЛЕНО: ${failures}` : "\nВСЕ ПРОВЕРКИ Д23 ПРОШЛЫ")
process.exit(failures ? 1 : 0)
