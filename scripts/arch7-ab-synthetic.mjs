/**
 * ARCH7 7.7: синтетические данные для --dry. ЧЕСТНАЯ ОГОВОРКА (bench/README.md,
 * ТЗ §8.3): это проверка арифметики и правил приёмки scripts/arch7-live-ab.mjs
 * на придуманных числах — НЕ измерение LLM и не основание для решения по
 * реальной методике. Числа сконструированы так, чтобы по каждому Xn --dry
 * проходил через СВОЮ ветку (принято / удалено / нужно больше данных), а не
 * только самый благоприятный случай.
 */
import { mulberry32 } from "./arch7-ab-lib.mjs"

/** Целевой исход --dry по эксперименту — для покрытия всех веток decideExperiment(). */
export const DRY_TARGET_OUTCOME = {
  X1: "принято", X2: "принято", X3: "принято", X4: "принято", X5: "удалено",
  X6: "принято", X7: "нужно больше данных", X8: "принято", X9: "удалено",
  X10: "принято", X11: "удалено", X12: "удалено",
  X17: "принято", X18: "принято",
}

function jitter(rng, base, spreadFrac = 0.08) {
  return Math.max(0, base * (1 + (rng() - 0.5) * 2 * spreadFrac))
}

/**
 * Один синтетический прогон (task, arm, rep) для эксперимента `expId` с
 * целевым исходом `target`. Возвращает usage-объект в форме метрик
 * hub-agent.mjs (ARCH7 7.7 расширение): достаточно полей, чтобы
 * extractMetric() в arch7-ab-lib.mjs посчитал любую метрику из таблицы X1–X12.
 */
export function syntheticUsage({ expId, target, arm, taskIndex, rng }) {
  const baseInput = 20000 + taskIndex * 3500
  const baseOutput = 1800 + taskIndex * 150
  const baseReasoning = 400
  // Направление и величина эффекта арма B относительно A — по целевому исходу.
  const effectPct = { "принято": -1, "удалено": 1, "нужно больше данных": -1 }[target]
  // Ревизия №2: no-gain теперь требует CI целиком выше порога, поэтому
  // «принято» в демонстрации берёт эффект с запасом к порогу −20 %.
  const magnitude = target === "нужно больше данных" ? 0.12 : 0.3 // заметный эффект, если данных мало — всё равно считаем реальным, нехватка — по числу задач, не по силе эффекта
  const isB = arm === "B"
  const mult = isB ? 1 + effectPct * magnitude : 1
  const cacheReadShare = 0.35, cacheWriteShare = 0.08
  const input = jitter(rng, baseInput * mult)
  const cacheRead = input * cacheReadShare, cacheWrite = input * cacheWriteShare
  const output = jitter(rng, baseOutput * mult)
  const reasoning = jitter(rng, baseReasoning * mult)
  const exploration = Math.max(0, Math.round(jitter(rng, (6 + taskIndex) * mult)))
  const toolCalls = Math.max(1, Math.round(exploration + jitter(rng, 4)))
  const failedEdits = target === "удалено" && isB ? Math.round(jitter(rng, 1.4)) : target === "принято" && isB ? 0 : Math.round(jitter(rng, 0.3)) + 1
  const rereads = Math.max(0, Math.round(jitter(rng, isB ? 1.5 : 1) ))
  const iterations = Math.max(1, Math.round(jitter(rng, 6 * mult)))
  // X9/catastrophic-regression демонстрация: на последней задаче эксперимента X9
  // рука B проваливает все 3 повтора, хотя A решает — показывает ветку "удалено"
  // по правилу "нет задачи, которую новая рука провалила во всех трёх повторах".
  // индекс 6 — long-4 при стандартном наборе DEFAULT_TASK_IDS (CLI): X9
  // считается только по scope "long" (arch7-ab-lib.mjs), демонстрация
  // катастрофической регрессии должна попасть в эту группу.
  const forcedFail = expId === "X9" && isB && taskIndex === 6
  const success = forcedFail ? false : rng() < (isB && target === "удалено" ? 0.8 : 0.95)
  return {
    inputTokens: Math.round(input), cacheReadInputTokens: Math.round(cacheRead), cacheCreationInputTokens: Math.round(cacheWrite),
    outputTokens: Math.round(output), reasoningTokens: Math.round(reasoning),
    toolCalls, explorationCallsBeforeFirstEdit: exploration, failedEdits, rereads, iterations,
    guardViolations: 0,
    continuationCacheHitRate: Math.min(1, jitter(rng, isB ? 0.94 : 0.6, 0.05)),
    // Ревизия №5: X8 считается по пулу запросов auto-continuation обеих рук.
    requestUsage: Array.from({ length: 4 }, () => {
      const inputTok = Math.round(jitter(rng, 8000))
      return { kind: "auto-continuation", providerId: null, input: inputTok, cacheRead: Math.round(inputTok * Math.min(1, jitter(rng, isB ? 0.94 : 0.6, 0.05))), cacheWrite: 0 }
    }),
    verifyOutputTokens: jitter(rng, (300 + taskIndex * 20) * mult),
    success, dry: true,
  }
}

/** Детерминированный rng для (experiment, task, arm, rep) — воспроизводимость --dry между запусками. */
export function syntheticRng(expId, taskId, arm, rep) {
  let seed = 0
  for (const ch of `${expId}|${taskId}|${arm}|${rep}`) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0
  return mulberry32(seed || 1)
}
