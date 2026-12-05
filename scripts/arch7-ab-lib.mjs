/**
 * ARCH7 7.7 (ТЗ §8.2 "7.7 Живой A/B и решения", §8.3 "Протокол живого A/B"):
 * общая библиотека для bench/arch7-live-ab.mjs — таблица гипотез X1–X12,
 * парный бутстреп и правила приёмки. Вынесено в отдельный модуль, чтобы
 * CLI-файл (scripts/arch7-live-ab.mjs) и самопроверка (--dry) делили один
 * код: число, которое проверяет --dry, — то же число, что считает живой
 * прогон, посчитанное той же функцией.
 *
 * Эта библиотека НЕ изменяет код методик (lib/mcp-hub/**): это инструмент
 * измерения и принятия решения, применяемый СНАРУЖИ к уже существующим
 * выключателям методик (REPORT-ARCH7-AB.md, lib/mcp-hub/defaults/experiments.ts).
 *
 * Честная оговорка (ТЗ §8.3, bench/README.md): --dry использует синтетические
 * числа только для проверки логики самого скрипта (арифметика, пороги,
 * бутстреп, идемпотентность обновления отчёта). Это НЕ измерение LLM и не
 * может быть основанием для решения «принято»/«удалено» по реальной методике.
 */

/* ------------------------------------------------------------------------ *
 * Таблица X1–X12 — переведена из ТЗ §8.3 построчно. metric/threshold —    *
 * человекочитаемые описания из ТЗ (для отчёта); rule — машинное правило   *
 * приёмки, реализованное НИЖЕ в decideExperiment(). Разные Xn используют  *
 * разные метрики и разные составные правила (компоновка не упрощена до   *
 * одной метрики — ТЗ пункт 7 делегированной задачи).                     *
 * ------------------------------------------------------------------------ */
export const EXPERIMENTS = [
  // S21, Д17 (ТЗ §2.17): X0 — A/A-калибровка стенда, НЕ методика. Обе руки
  // идентичны (bench/arch7-ab.config.X0.json, aaMode); цель — измерить
  // aaFalsePositiveRate правил экономики/качества и внутризадачную дисперсию
  // (вход plannedPower). Вердикт по методике на X0 не выносится: decision —
  // калибровочные числа (см. aaCalibration в scripts/arch7-ab-lib.mjs).
  { id: "X0", methodology: null, hypothesis: "A/A-калибровка стенда (обе руки одинаковы): ложноположительности правил и дисперсия для plannedPower", metric: "aaFalsePositiveRate ≤ 10 %, sdLog", threshold: "правила с A/A-FP > 10 % не используются в раунде (rule-uncalibrated)", rule: { kind: "aaCalibration" } },
  { id: "X1", methodology: "mask-batches", hypothesis: "Маскирование пачками (clearAtLeast 8K) против по-шаговой замены; вариант «по возрасту» (последние 10 результатов целиком)", metric: "эффективные оплачиваемые токены", threshold: "−10% при не-ухудшении", requires: { promptCache: true }, rule: { kind: "pairedPercent", percent: -10, scope: "all" } },
  { id: "X2", methodology: "lazy-threshold", activation: { names: ["lazy-threshold"], minShare: 0.9 }, hypothesis: "Пороговый lazy-tools выше порога: сторонние схемы > 10K токенов (фикстура bench/fixtures/big-schema-mcp.mjs, обе руки) уходят за search_tools (B) против всех схем в запросе (A, без lazy-tools) — ревизия 2026-12-05: прежний X2 шёл A/A, схемы 2,7K не достигали порога", metric: "токены на long-1 и short", threshold: "long-1 не хуже Q; short −30%", rule: { kind: "splitTaskGroups", groups: [{ match: (taskId) => taskId === "long-1", percent: 0, label: "long-1", minTasks: 1 }, { match: (taskId, group) => group === "short", percent: -30, label: "short" }] } },
  { id: "X3", methodology: "repo-map-state", activation: { names: ["repo-map-state"], minShare: 0.9 }, hypothesis: "repo_map (PageRank, 1K) в <state> в начале задачи — на задачах разведки в крупном репозитории (ревизия 2026-12-05: медиана разведочных вызовов 1–2 давала эффект пола)", metric: "эффективные оплачиваемые токены (основная), разведочные вызовы до первой правки (вторичная)", threshold: "−10% токенов при не-ухудшении", rule: { kind: "pairedPercent", percent: -10, scope: "all", secondary: "explorationCallsBeforeFirstEdit" } },
  { id: "X4", methodology: "script-tools", activation: { names: ["script-tools"], minShare: 0.3 }, hypothesis: "Скрипт вызывает инструменты (песочница), когда результат чтений нужен отфильтрованным/агрегированным (ревизия 2026-12-04: не по счётчику ≥ 3 чтений)", metric: "токены на задачах разведки", threshold: "−25%, 0 нарушений guards", rule: { kind: "pairedPercent", percent: -25, requireZero: "guardViolations" } },
  { id: "X5", status: "removed", removed: { date: "2026-12-05", reason: "методика удалена: живой A/B — окно 200 дало +9 % токенов на 180 прогонах против окна 120; окно read_file_range остаётся 120, флаг и конфиги убраны" }, methodology: "read-window-200", hypothesis: "Окно read_file_range 120 против 200 строк (низкий приоритет: опубликованный оптимум SWE-agent ≈ 100 строк; кандидат на замену — окно по границам символа)", metric: "доля решённых, повторные чтения", threshold: "не-ухудшение, токены −5%", rule: { kind: "nonInferiorityPlusPercent", percent: -5, secondaryMetricKey: "rereads" } },
  // 2026-12-05: X6 переделан (был снят как неизмеримый на DeepSeek V4.1 Flash, данные ab-results-klio-X6 не удаляются):
  // слабая быстрая модель NVIDIA build + синтаксически хрупкие задачи; отказ проверки до записи — не неудачная
  // правка (metrics.preWriteRefusals отдельно, смещение против B убрано); срабатывание — preWriteRefusals руки B.
  { id: "X6", activation: { names: ["patch-syntax-check"], minShare: 0.2 }, methodology: "patch-syntax-check", hypothesis: "apply_patch с проверкой синтаксиса до записи (файл остаётся целым) против записи и микро-проверки после", metric: "доля неудачных правок (без отказов проверки до записи), итерации", threshold: "−20% неудачных правок", rule: { kind: "pairedPercent", percent: -20, metricKey: "failedEditRate", secondary: "iterations", guardMetricKey: "effectiveInputTokens", guardTolerancePercent: 5 } },
  { id: "X7", methodology: "phase-effort", hypothesis: "Усилие по фазам (low на разведке)", metric: "выходные и reasoning-токены", threshold: "−15% при не-ухудшении", requires: { reasoningEffort: true }, rule: { kind: "pairedPercent", percent: -15, metricKey: "outputPlusReasoningTokens" } },
  { id: "X8", methodology: "ttl-continuation", hypothesis: "Автопродолжение в пределах TTL", metric: "доля попаданий в кэш у продолжений", threshold: "≥ 90% попаданий и прирост к A, токены не выше A +5%", requires: { promptCache: true }, rule: { kind: "rateThreshold", metricKey: "continuationCacheHitRate", minRate: 0.9, minContinuations: 20, minTasks: 4, guardMetricKey: "effectiveInputTokens", guardTolerancePercent: 5 } },
  { id: "X9", methodology: ["explore-scout", "phase-checkpoint"], hypothesis: "explore-scout и phase-checkpoint вживую (каждый отдельно)", metric: "токены и доля решённых на long-задачах", threshold: "удалить при экономии < 10%", requires: { promptCache: true }, rule: { kind: "freezeOrRemove", percent: -10, scope: "long" } },
  { id: "X10", methodology: "structural-grep", activation: { names: ["structural-grep"], minShare: 0.3 }, hypothesis: "Структурный поиск ast-grep как режим grep_files (mode: \"ast\") — на задачах структурного рефакторинга в крупном репозитории (ревизия 2026-12-05: grep_files звался 7 раз на 30 прогонов)", metric: "эффективные оплачиваемые токены (основная), разведочные вызовы (вторичная)", threshold: "−10% токенов при не-ухудшении", rule: { kind: "pairedPercent", percent: -10, scope: "all", secondary: "explorationCallsBeforeFirstEdit" } },
  { id: "X11", methodology: null, activation: { names: ["hook-verify"], minShare: 0.5 }, hypothesis: "Гибрид: синтаксис-проверка каждой правки (patch-syntax-check, обе руки) + линтер хуком PostToolBatch вместо проверки после каждой правки", metric: "итерации «правка → проверка», токены вывода", threshold: "−20% вывода проверок без роста неудачных правок", rule: { kind: "pairedPercent", percent: -20, metricKey: "verifyOutputTokens", guardMetricKey: "failedEditRate" } },
  { id: "X12", methodology: null, hypothesis: "Режим E против Q после 7.6", metric: "эффективные оплачиваемые токены", threshold: "справочно: точка кривой «стоимость/качество» E против Q, не кандидат на удаление (ревизия 2026-12-04)", rule: { kind: "pairedPercent", percent: -15, frameOnly: true } },
  // X13–X16 (2026-12-05): автоматические методики сборки контекста (lib/mcp-hub/agent/context-methods.ts), рука A = X0-базис, B = базис + методика.
  // X15/X16 удалены тем же днём по итогам живого A/B (status: "removed": живой прогон отказывает, строки — для истории и пересчёта).
  { id: "X13", methodology: "relevance-retrieval", hypothesis: "Подбор контекста по релевантности (BM25 + пути) вместо «всё, что было»: нерелевантные старые результаты — за recall:id", metric: "эффективные оплачиваемые токены", threshold: "−10% при не-ухудшении", rule: { kind: "pairedPercent", percent: -10, scope: "all" } },
  { id: "X14", methodology: "cheap-summary", activation: { names: ["cheap-summary"], minShare: 0.5 }, hypothesis: "Сжатие хвоста хода дешёвой моделью вместо маскирования/вытеснения при пороге контекста (fallback — прежнее); ревизия 2026-12-05: обе руки — режим экономии с ручным порогом компакции ≈ 50K (MCP_BENCH_ECONOMY_PATCH), чтобы компакция случалась (прежде quality-режим, compressions = 0 во всех прогонах)", metric: "эффективные оплачиваемые токены (вкл. токены сводки)", threshold: "−10% при не-ухудшении", rule: { kind: "pairedPercent", percent: -10, scope: "all" } },
  { id: "X15", status: "removed", removed: { date: "2026-12-05", reason: "методика удалена: живой A/B — эффект ≈0 на 300 прогонах (в пределах шума); код, флаг и конфиги убраны" }, methodology: "merge-repeat-reads", hypothesis: "Склейка повторных чтений одного файла: в запросе — последнее полное чтение, ранние — маркер", metric: "эффективные оплачиваемые токены", threshold: "−5% при не-ухудшении", rule: { kind: "pairedPercent", percent: -5, scope: "all" } },
  { id: "X16", status: "removed", removed: { date: "2026-12-05", reason: "методика удалена: живой A/B — вред +10,1 % токенов при равном качестве; код, флаг и конфиги убраны" }, methodology: "truncate-expand", hypothesis: "Обрезка вывода > 4000 токенов до головы+хвоста с recall (вместо капов режима до 25K)", metric: "эффективные оплачиваемые токены", threshold: "−10% при не-ухудшении", rule: { kind: "pairedPercent", percent: -10, scope: "all" } },
  // X17 (2026-12-05): внешний контроллер контекста на Drex (Nace systemone) — НЕ флаг experiments.ts,
  // а клиент бенча (bench/drex-context.mjs; каталог — кодовый индекс хаба). A = X0-базис, B = базис +
  // пакет/подсказка Drex в первом сообщении. Доставка — metrics.drex (verifyDrexArmDelivery); прогоны B
  // с drexFallback — infra (переснимаются, в метрику не идут). Стоимость Drex — отдельно (drexArmSummary).
  { id: "X17", methodology: "drex-context-controller", armDelivery: "drex", hypothesis: "Контекст до старта агента собирает Drex-контроллер (outline кодового индекса → noul-вопросы «нужен ли файл?», добор по рёбрам импорта, sufficiency), пакет срезов ≤2K токенов / подсказка путей в первом сообщении", metric: "эффективные оплачиваемые токены LLM (Drex — отдельно, drexCostUsd)", threshold: "−10% при не-ухудшении", rule: { kind: "pairedPercent", percent: -10, scope: "all" } },
  // X18 (2026-12-05, редизайн): ленивые схемы кодового индекса. A = X0-базис (схемы code_outline/code_search/
  // code_refs/code_symbol в каждом запросе), B = базис + lazy-code-index (схемы — за search_tools, группа code-index,
  // вызов call_tool голым именем). Прежний дизайн «индекс выкл/вкл» показал +16,6 % токенов от индекса при
  // качестве 10/10 в обеих руках и ≈520 ток. схем на запрос — проверяем, снимает ли ленивая загрузка эту цену.
  // Доставка — флаг в effective-config.experimentsAll; срабатывание — событие method-activation lazy-code-index.
  { id: "X18", methodology: "lazy-code-index", activation: { names: ["lazy-code-index"], minShare: 0.9 }, hypothesis: "Схемы инструментов кодового индекса грузятся лениво (search_tools) против схем в каждом запросе", metric: "эффективные оплачиваемые токены LLM, доля решённых", threshold: "−5% токенов при не-ухудшении", rule: { kind: "pairedPercent", percent: -5, scope: "all" } },
]

/* ------------------------------------------------------------------------ *
 * Детерминированный PRNG (mulberry32) — нужен только для воспроизводимости *
 * --dry (одинаковые синтетические числа и бутстреп между запусками); для  *
 * живых данных сид не важен, Math.random подходит без него.               *
 * Без новых npm-зависимостей — встроенный Math.random/crypto.             *
 * ------------------------------------------------------------------------ */
export function mulberry32(seed) {
  let a = seed >>> 0
  return function rng() {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * Парный бутстреп (percentile bootstrap), ≥ 2000 ресэмплов по умолчанию
 * (ТЗ §8.3 делегированной задачи, п.4). Ресэмплирует n пар с возвращением,
 * считает статистику (по умолчанию — медиану) на каждом ресэмпле, отдаёт
 * нижнюю/верхнюю границу 90% интервала (5-й/95-й перцентиль).
 * S21, Д23: bootstrapCI — то же с произвольными перцентилями (интерим-порог
 * 97.5%/2.5% для досрочной остановки).
 */
export function bootstrapCI(diffs, { resamples = 2000, rng = Math.random, statistic = median, lowerP = 0.05, upperP = 0.95 } = {}) {
  const n = diffs.length
  if (!n) return { lower: null, upper: null, resamples, n }
  const stats = new Array(resamples)
  for (let i = 0; i < resamples; i++) {
    const sample = new Array(n)
    for (let j = 0; j < n; j++) sample[j] = diffs[Math.floor(rng() * n)]
    stats[i] = statistic(sample)
  }
  stats.sort((a, b) => a - b)
  const idx = p => Math.min(resamples - 1, Math.max(0, Math.round(p * (resamples - 1))))
  return { lower: stats[idx(lowerP)], upper: stats[idx(upperP)], resamples, n }
}

export function pairedBootstrap(diffs, { resamples = 2000, rng = Math.random, statistic = median } = {}) {
  return bootstrapCI(diffs, { resamples, rng, statistic, lowerP: 0.05, upperP: 0.95 })
}

/* ------------------------------------------------------------------------ *
 * Версии правила решения (2026-12-05, решение пользователя).               *
 * Правило: бутстреп-интервал медианы парной разницы; «принято» — верх < 0  *
 * (и медиана ≤ порога), «вредно» — низ > 0, «нет выигрыша» — низ > порога. *
 *  v1 — 90 % двусторонний (5 % / 95 %): на A/A X0 klio ложные вердикты     *
 *       12,8 % (dahl 11,5 %) при допуске 10 % → rule-uncalibrated.         *
 *  v2 — 95 % двусторонний (2,5 % / 97,5 %), те же границы, что у прежнего  *
 *       interim-strict. Выбран он, а не «95 % односторонний»: односторонний*
 *       95 % — это ровно граница 95 % (верх) / 5 % (низ), т.е. то же, что  *
 *       v1, и FP не меняет; ≈9 % на klio X0 давал именно 2,5 %/97,5 %.      *
 * Версия ОДНА на все решения: economyDecision, nonInferiorityDecision,     *
 * CI разности X8 (continuationCacheStats), A/A-калибровка X0 (aaCalibration*
 * гоняет тот же economyDecision той же версии) и гейт калибровки. Порог    *
 * допуска A/A-FP (10 %) не меняется.                                       *
 * Интерим (досрочная остановка): в v1 был строже финала (2,5/97,5 против   *
 * 5/95); в v2 совпадает с финалом (2,5/97,5) — инвариант «интерим-стоп ⇒   *
 * тот же финальный вердикт на тех же данных» сохраняется (равные границы). *
 * ------------------------------------------------------------------------ */
export const DECISION_RULES = Object.freeze({
  1: Object.freeze({ version: 1, label: "bootstrap 90% two-sided (5%/95%)", lowerP: 0.05, upperP: 0.95, interimLowerP: 0.025, interimUpperP: 0.975 }),
  2: Object.freeze({ version: 2, label: "bootstrap 95% two-sided (2.5%/97.5%)", lowerP: 0.025, upperP: 0.975, interimLowerP: 0.025, interimUpperP: 0.975 }),
})
/** Текущая версия правила для всех будущих решений стенда. */
export const DECISION_RULE_VERSION = 2

/**
 * 2026-12-05: эксперимент снят с замера (status: "dropped") или методика удалена из кода
 * (status: "removed") — живой прогон отказывает, пересчёт старых данных/--dry работают.
 */
export function droppedExperimentReason(experimentId) {
  const e = EXPERIMENTS.find(x => x.id === experimentId)
  if (e?.status === "dropped") return e.dropped?.reason ?? "снят с замера"
  if (e?.status === "removed") return e.removed?.reason ?? "методика удалена"
  return null
}

export function decisionRule(version = DECISION_RULE_VERSION) {
  const rule = DECISION_RULES[Number(version)]
  if (!rule) throw new Error(`неизвестная версия правила решения: ${version} (есть: ${Object.keys(DECISION_RULES).join(", ")})`)
  return rule
}

/** Бутстреп-интервал решения по версии правила (финал или интерим). */
export function decisionCI(diffs, { ruleVersion = DECISION_RULE_VERSION, interimStrict = false, resamples = 2000, rng = Math.random, statistic = median } = {}) {
  const rule = decisionRule(ruleVersion)
  const lowerP = interimStrict ? rule.interimLowerP : rule.lowerP
  const upperP = interimStrict ? rule.interimUpperP : rule.upperP
  return { ...bootstrapCI(diffs, { resamples, rng, statistic, lowerP, upperP }), lowerP, upperP, ruleVersion: rule.version, ...(interimStrict ? { strict: true } : {}) }
}

/** Относительная разница в процентах: (b - a) / |a| * 100; null если a <= 0. */
export function percentDiff(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0) return null
  return ((b - a) / a) * 100
}

/**
 * Сворачивает повторы (3 на задачу и руку) в одно число на задачу —
 * медиана по повторам, как в bench/metrics.mjs median(). Повторы с
 * null/NaN (упавший прогон) не участвуют; задача без успешных повторов
 * даёт null (её нельзя использовать в парном сравнении этой метрики).
 */
export function perTaskMedian(repsByTask) {
  const out = {}
  for (const [task, values] of Object.entries(repsByTask)) out[task] = median(values)
  return out
}

/**
 * Парный процент по общим задачам: для каждой задачи, где у ОБЕИХ рук есть
 * конечная медиана по повторам, считает percentDiff(A, B). Возвращает
 * массив процентов (по задачам) и список задач, выпавших из сравнения
 * (нет данных хотя бы у одной руки) — это не нулится, а явно перечисляется
 * (та же честность, что у bench/metrics.mjs: null, а не 0 по умолчанию).
 */
export function pairedPercentsByTask(medianA, medianB) {
  const tasks = Object.keys(medianA).filter(t => t in medianB)
  const percents = [], usedTasks = [], skipped = []
  for (const task of tasks) {
    const a = medianA[task], b = medianB[task]
    const pct = percentDiff(a, b)
    if (pct === null) { skipped.push(task); continue }
    percents.push(pct); usedTasks.push(task)
  }
  return { percents, usedTasks, skipped }
}

/**
 * Решение по экономии (ТЗ §8.3): принят, если медиана парной разницы не
 * хуже порога (percent <= threshold, threshold отрицательный — экономия)
 * И верхняя граница 90% бутстреп-интервала < 0 (значит разница надёжно
 * отрицательна, не шум). Недостаточно задач с валидным сравнением (< 4) —
 * «нужно больше данных»: на выборке < 4 медиана и бутстреп статистически
 * не информативны при протоколе из 10 задач.
 */
export function economyDecision(percents, thresholdPercent, { resamples = 2000, rng = Math.random, minTasks = 4, interimStrict = false, ruleVersion = DECISION_RULE_VERSION } = {}) {
  const rv = decisionRule(ruleVersion).version
  if (percents.length < minTasks) return { status: "нужно больше данных", reason: `валидных задач для парного сравнения: ${percents.length} (< ${minTasks})`, medianPercent: median(percents), boot: null, reasonCode: "insufficient-pairs", ruleVersion: rv }
  const medianPercent = median(percents)
  // S21, Д23: интерим-решение (досрочная остановка) — более строгий
  // бутстреп-интервал 97.5%/2.5% вместо 90%: событие «upper(0.975) < 0»
  // влечёт «upper(0.95) < 0» (и симметрично для lower), поэтому интерим-стоп
  // по строгому порогу гарантирует тот же вердикт у финальных правил на тех
  // же данных — многократные взгляды не надувают ошибку I рода сверх
  // финального уровня.
  // 2026-12-05: границы — по версии правила (decisionCI, DECISION_RULES).
  // v1: интерим 97,5/2,5 строже финала 95/5; v2: финал = интерим = 97,5/2,5.
  // (v1 считал интерим после лишнего 90%-бутстрепа тем же rng — сохранено,
  // чтобы пересчёт v1 был байт-в-байт прежним.)
  if (interimStrict && rv === 1) pairedBootstrap(percents, { resamples, rng })
  const boot = decisionCI(percents, { ruleVersion: rv, interimStrict, resamples, rng })
  const meetsThreshold = medianPercent !== null && medianPercent <= thresholdPercent
  const bootNegative = boot.upper !== null && boot.upper < 0
  // S21, Д11: статусу сопутствует reasonCode — «удалено» обязано различать
  // «доказан вред» и «не доказана польза» (отчёт s20 писал «порог достигнут»
  // по одной медиане без CI — запрещено).
  // S21, Д19: трёхзначное решение с зоной неопределённости (вместо
  // «не принято → удалить»): inconclusive → последовательное добавление
  // повторов до nMax (делает вызывающий), и только на cap — DoD-правило
  // «не доказано → удалено» (inconclusive-at-cap).
  // Ревизия №2: (1) harmful проверяется ДО no-gain — раньше при
  // отрицательном пороге max(0, t/2) = 0, и «значимо дороже» всегда
  // уходило в no-gain, а ветка harmful была недостижима; (2) no-gain —
  // это ДОКАЗАННОЕ отсутствие нужной экономии: весь CI выше порога
  // (даже оптимистичная граница не достигает threshold); (3) всё прочее
  // (CI перекрывает порог/ноль) — inconclusive-ci: добирать повторы,
  // «не доказано → удалено» допустимо только на cap (Д19, делает вызывающий).
  const reasonCode = meetsThreshold && bootNegative ? "accepted"
    : boot.lower !== null && boot.lower > 0 ? "harmful"
    : boot.lower !== null && boot.lower > thresholdPercent ? "no-gain"
    : "inconclusive-ci"
  const status = reasonCode === "accepted" ? "принято"
    : reasonCode === "inconclusive-ci" ? "нужно больше данных"
    : "удалено"
  return { status, reasonCode, medianPercent, boot, meetsThreshold, bootNegative, thresholdPercent, ruleVersion: rv }
}

/**
 * S21, Д5: non-inferiority — «не хуже с допуском» вместо строгого улучшения.
 * Дефект s20: «long-1 не хуже Q» (ТЗ §8.3) кодировался как percent: 0 через
 * economyDecision, который требует медиану ≤ 0 И верх CI < 0 — то есть строгое
 * УЛУЧШЕНИЕ. Принято, если верх 90 % CI медианы парной разницы ≤ margin
 * (по умолчанию +5 %): методика не хуже базовой больше чем на margin.
 */
export function nonInferiorityDecision(percents, marginPercent = 5, { resamples = 2000, rng = Math.random, minTasks = 5, interimStrict = false, ruleVersion = DECISION_RULE_VERSION } = {}) {
  const rv = decisionRule(ruleVersion).version
  if (percents.length < minTasks) return { status: "нужно больше данных", reason: `валидных повторов для non-inferiority: ${percents.length} (< ${minTasks})`, medianPercent: median(percents), boot: null, reasonCode: "insufficient-pairs", ruleVersion: rv }
  const medianPercent = median(percents)
  // S21, Д23 / 2026-12-05: границы по версии правила (см. economyDecision)
  if (interimStrict && rv === 1) pairedBootstrap(percents, { resamples, rng })
  const boot = decisionCI(percents, { ruleVersion: rv, interimStrict, resamples, rng })
  const upper = boot.upper
  if (upper !== null && upper <= marginPercent) return { status: "принято", reasonCode: "accepted", medianPercent, boot, marginPercent, ruleVersion: rv }
  if (upper !== null && medianPercent !== null && medianPercent > marginPercent) return { status: "удалено", reasonCode: "no-gain", medianPercent, boot, marginPercent, ruleVersion: rv }
  return { status: "нужно больше данных", reasonCode: "inconclusive-ci", medianPercent, boot, marginPercent, ruleVersion: rv }
}

/**
 * S21, Д17 п.2: ОСНОВНАЯ метрика экономии — по ВСЕМ прогонам, а не только
 * успешным (s20 сравнивал медианы успешных повторов — ошибка выжившего:
 * дешёвые провалы B не штрафовались, дорогие успехи штрафовались).
 *   tokensPerSolved(task, arm) = Σ effectiveTokens(валидных прогонов) / max(1, успешных)
 *   tokensPerRun(task, arm)    = Σ / валидных
 * Прогоны infra исключаются обоими счётчиками (Д12).
 */
export function tokensPerSolvedAndPerRun(runsOfTaskArm, provider, metricKey = "effectiveInputTokens") {
  const valid = runsOfTaskArm.filter(r => r.failureClass !== "infra" && r.failureClass !== "config")
  const values = valid.map(r => extractMetric(r.metrics, provider, metricKey)).filter(Number.isFinite)
  const solved = valid.filter(r => r.success).length
  const total = values.reduce((s, v) => s + v, 0)
  return {
    tokensPerSolved: solved > 0 ? total / solved : null,
    tokensPerRun: values.length ? total / values.length : null,
    validRuns: values.length,
    solvedRuns: solved,
    // вспомогательная (для отчёта, НЕ для вердикта): медиана успешных
    successOnlyMedian: values.length && solved ? median(values) : null,
  }
}

/**
 * S21, Д17 п.3: иерархический бутстреп — ресэмплируются ЗАДАЧИ, внутри задачи
 * ПОВТОРЫ (две ступени). Обычный бутстреп по 6–10 задачам игнорирует
 * внутризадачный разброс (CV эффективных токенов ≈ 71 % по данным s20),
 * из-за чего A/A давал «значимую» экономию −43,7 % (X4, Д17).
 * percentsByTask: [{ task, percents: [разности повторов внутри задачи] }, ...]
 */
export function hierarchicalBootstrap(percentsByTask, { resamples = 2000, rng = Math.random } = {}) {
  const tasks = percentsByTask.filter(t => t.percents.length > 0)
  if (!tasks.length) return { lower: null, upper: null, medianPercent: null, resamples, nTasks: 0 }
  const taskMedians = () => {
    const medians = []
    for (let t = 0; t < tasks.length; t++) {
      // ступень 1: выбор задач С ВОЗВРАЩЕНИЕМ
      const task = tasks[Math.floor(rng() * tasks.length)]
      // ступень 2: повторы внутри задачи с возвращением
      const p = task.percents
      const vals = []
      for (let i = 0; i < p.length; i++) vals.push(p[Math.floor(rng() * p.length)])
      medians.push(median(vals))
    }
    return medians
  }
  const overall = []
  for (let r = 0; r < resamples; r++) {
    const medians = taskMedians().filter(Number.isFinite)
    if (medians.length) overall.push(median(medians))
  }
  overall.sort((a, b) => a - b)
  const q = p => overall.length ? overall[Math.min(overall.length - 1, Math.floor(p * overall.length))] : null
  const allPercents = tasks.flatMap(t => t.percents)
  return { lower: q(0.05), upper: q(0.95), medianPercent: median(allPercents), resamples, nTasks: tasks.length }
}

// S21, Д10: mulberry32 уже экспортирован выше (детерминизм бутстрепа);
// seed вычисляется и фиксируется в result.json вызывающим (arch7-live-ab.mjs).

/**
 * S21, Д18: не-ухудшение качества — стратифицированный по задачам тест
 * (Кохрана–Мантеля–Хензеля) вместо «катастрофа 0/3». Дефект s20: при
 * одинаковых руках и 3 повторах гард «B провалила задачу во всех 3 повторах,
 * A решила хотя бы раз» срабатывал с вероятностью ≈ 0,70 — «регрессии» X4/X6/X9a
 * были шумом. Теперь регрессия = односторонний p < 0,05 ПО ХОДУ ВСЕГО набора
 * (CMH по таблицам 2×2 задач) И падение общей успешности ≥ 10 п.п.
 * «Катастрофа» остаётся диагностическим флагом; как основание для «удалено» —
 * только при ≥ 10 повторах на задачу.
 */
export function qualityNonRegression(solvedByTaskA, solvedByTaskB, totalTasks, { reps = 3, catastrophicMinReps = 10 } = {}) {
  const tasks = Object.keys(solvedByTaskA).filter(t => t in solvedByTaskB)
  const solvedTasksA = tasks.filter(t => solvedByTaskA[t] > 0).length
  const solvedTasksB = tasks.filter(t => solvedByTaskB[t] > 0).length
  const shareDropInTasks = solvedTasksA - solvedTasksB
  const catastrophic = tasks.filter(t => solvedByTaskB[t] === 0 && solvedByTaskA[t] > 0)
  // CMH: стратифицированный по задачам односторонний тест B хуже A.
  // Страта k (задача): таблица 2×2 [B-успехи, B-провалы] × [A-успехи, A-провалы].
  const cmh = cmhOneSidedP(tasks.map(t => ({ a: solvedByTaskA[t], b: solvedByTaskB[t], n: reps })))
  const totalRunsA = tasks.reduce((s, t) => s + solvedByTaskA[t], 0)
  const totalRunsB = tasks.reduce((s, t) => s + solvedByTaskB[t], 0)
  const shareA = tasks.length ? totalRunsA / (tasks.length * reps) : 0
  const shareB = tasks.length ? totalRunsB / (tasks.length * reps) : 0
  const shareDropPp = (shareA - shareB) * 100
  const regression = cmh !== null && cmh < 0.05 && shareDropPp >= 10
  const catastrophicRelevant = reps >= catastrophicMinReps && catastrophic.length > 0
  const ok = !regression && !catastrophicRelevant
  return { ok, solvedTasksA, solvedTasksB, shareDropInTasks, catastrophic, totalTasks: totalTasks ?? tasks.length, cmhP: cmh, shareDropPp, regression, catastrophicRelevant, reps }
}

/** Односторонний p-value теста Кохрана–Мантеля–Хензеля (B хуже A) по стратам-задачам. */
function cmhOneSidedP(strata) {
  // Стандартная статистика CMH: Σ(O−E) / sqrt(ΣV), где для страты с a,b из n:
  // O = b (успехи B), E = (a+b)/2 при равных n повторов, V = n*(a+b)*(2n−a−b)/(4*(2n−1)).
  let sumO = 0, sumE = 0, sumV = 0
  for (const { a, b, n } of strata) {
    if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(n) || n <= 0) return null
    sumO += b
    sumE += (a + b) / 2
    const N = 2 * n
    sumV += (n * (a + b) * (N - a - b)) / (4 * (N - 1))
  }
  if (sumV <= 0) return null
  const z = (sumO - sumE) / Math.sqrt(sumV)
  // односторонний p при H1 «B хуже» (меньше успехов, z отрицателен):
  // p = Φ(z) — маленький z (сильно меньше нуля) даёт маленький p.
  return normalCdf(z)
}

/** Φ(z) стандартного нормального распределения (аппроксимация Абрамовица–Стегуна 26.2.17). */
function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z))
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  const p = 1 - (Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI)) * poly
  return z >= 0 ? p : 1 - p
}

/**
 * S21, Д7: защита от петель — пара попадает в серию превышения ТОЛЬКО если
 * B не решила задачу (петля = расход без результата) или B упёрлась в лимит
 * (loop-guard/budget/iteration-limit). Дефект s20: гард считал ЛЮБЫЕ пары,
 * включая: (а) успешную B с промахом кэша провайдера-заместителя (эффективные
 * токены ≈ 3× при равном сыром входе — X11 short-2 r2, A 35371/B 32322);
 * (б) ранний провал A при решённой B («B дороже в 2 раза» — X10/X9a/X3).
 * Сравниваются СЫРЫЕ входные токены (кэш-коэффициенты на заместителе шумят),
 * плюс отдельно итерации. Возвращает индекс стоп-пары или null.
 */
export function budgetLoopGuardIndex(orderedPairs) {
  // orderedPairs: [{ a: {in, iter, ok, end}, b: {in, iter, ok, end} }]
  let streak = 0
  for (let i = 0; i < orderedPairs.length; i++) {
    const pair = orderedPairs[i]
    const a = pair?.a, b = pair?.b
    if (!a || !b) { streak = 0; continue }
    const bLooped = !b.ok || ["loop-guard", "budget", "iteration-limit"].includes(b.end ?? "")
    const aIn = Number.isFinite(a.in) ? a.in : null
    const bIn = Number.isFinite(b.in) ? b.in : null
    const inputExceeded = aIn !== null && bIn !== null && aIn > 0 && bIn > aIn * 2
    const iterExceeded = Number.isFinite(a.iter) && Number.isFinite(b.iter) && a.iter > 0 && b.iter > a.iter * 2
    const exceeded = bLooped && (inputExceeded || iterExceeded)
    streak = exceeded ? streak + 1 : 0
    if (streak >= 3) return i
  }
  return null
}

/**
 * S21, Д17: A/A-калибровка стенда (X0). Обе руки — базовый конфиг; по факту
 * одинаковых рук оценивается aaFalsePositiveRate каждого правила: доля
 * симуляций/задач, где правило «экономии» или гард качества дали вердикт,
 * хотя руки одинаковы. > 10 % — правило не используется в раунде
 * (reasonCode: "rule-uncalibrated").
 */
// 2026-12-05 (X13 klio, rule-uncalibrated): правило применяется к ПОЗАДАЧНОЙ
// медиане по повторам (aggregate → perTaskMedian), а калибровка ресэмплировала
// одиночные пары — шум задачи завышен в √reps раз, поле reps писалось, но не
// использовалось. perTaskReps (k ≥ 1): значение задачи в A/A-ресэмпле — медиана
// k пар из пула (как правило видит задачу с k повторами). По умолчанию 1 —
// прежнее поведение (запись X0.result.json не меняется). Гейт вызывает с
// фактическими nTasks/reps эксперимента (calibrationForExperiment).
export function aaCalibration(pairedPercents, { reps = 3, perTaskReps = 1, qualityPairs = null, thresholds = AA_DEFAULT_THRESHOLDS, nTasks = null, resamples = 1000, rng = Math.random, maxFalseRate = 0.10, ruleVersion = DECISION_RULE_VERSION } = {}) {
  // 2026-12-05: калибровка — ТЕМ ЖЕ правилом (той же версией), что решение
  const rv = decisionRule(ruleVersion).version
  // Ревизия №2: прежняя мера (доля пар с |Δ| > 15 %) — это мера ШУМА, а не
  // частоты ложных вердиктов правила. Теперь FP-rate считается прямо:
  // на A/A-данных (истинный эффект 0) ресэмплируются наборы из nTasks пар
  // и через ТО ЖЕ economyDecision выносится вердикт. Ложный вердикт —
  // «принято» (ложная экономия) или «harmful» (ложный вред); no-gain на
  // A/A — верный ответ (экономии действительно нет). Берётся худший порог.
  const values = pairedPercents.filter(p => p !== null && Number.isFinite(p))
  const noiseShareOver15 = values.length ? values.filter(p => Math.abs(p) > 15).length / values.length : null
  let aaFalsePositiveRateQuality = null
  if (qualityPairs && qualityPairs.length) aaFalsePositiveRateQuality = qualityPairs.filter(q => q === true).length / qualityPairs.length
  const size = Math.max(4, nTasks ?? Math.min(10, values.length))
  // Шум центрируется в лог-шкале: калибруется правило при НУЛЕВОМ эффекте
  // (как в симуляции ревизии), систематический сдвиг рук отдельно — biasPercent.
  const logs = values.filter(p => p > -100).map(p => Math.log1p(p / 100))
  const logMedian = median(logs)
  const centered = logs.map(l => (Math.exp(l - (logMedian ?? 0)) - 1) * 100)
  const biasPercent = logMedian === null ? null : (Math.exp(logMedian) - 1) * 100
  const perThreshold = {}
  let worst = null
  if (centered.length >= 4) {
    for (const threshold of thresholds) {
      let accepted = 0, harmful = 0
      for (let i = 0; i < resamples; i++) {
        const sample = []
        const k = Math.max(1, Math.floor(perTaskReps))
        for (let j = 0; j < size; j++) {
          if (k === 1) { sample.push(centered[Math.floor(rng() * centered.length)]); continue }
          const draws = []
          for (let q = 0; q < k; q++) draws.push(centered[Math.floor(rng() * centered.length)])
          sample.push(median(draws))
        }
        const d = economyDecision(sample, threshold, { resamples: 200, rng, ruleVersion: rv })
        if (d.reasonCode === "accepted") accepted++
        else if (d.reasonCode === "harmful") harmful++
      }
      const rate = (accepted + harmful) / resamples
      perThreshold[threshold] = { falseAccepted: accepted / resamples, falseHarmful: harmful / resamples, falseRate: rate }
      if (worst === null || rate > worst) worst = rate
    }
  }
  const aaFalsePositiveRateEconomy = worst
  const pass = aaFalsePositiveRateEconomy !== null && aaFalsePositiveRateEconomy <= maxFalseRate
    && (aaFalsePositiveRateQuality === null || aaFalsePositiveRateQuality <= maxFalseRate)
  return { pass, ruleVersion: rv, decisionRule: decisionRule(rv).label, maxFalseRate, aaFalsePositiveRateEconomy, aaFalsePositiveRateQuality, perThreshold, noiseShareOver15, biasPercent, sdLog: sdOf(logs), n: values.length, sampleSize: size, reps, perTaskReps: Math.max(1, Math.floor(perTaskReps)) }
}

/**
 * 2026-12-05: калибровка под КОНКРЕТНЫЙ эксперимент — те же A/A-пары X0, но
 * размер ресэмпла = число задач эксперимента и значение задачи = медиана по
 * его минимальному числу повторов на задачу. Раньше гейт читал pass X0,
 * посчитанный для 15 задач × 1 пара, и применял его к 10 задачам × 3–9
 * повторов (ложный rule-uncalibrated при достаточном числе повторов, и
 * наоборот — заниженный FP для эксперимента с меньшим числом задач).
 */
export function calibrationForExperiment(x0PairedPercents, { nTasks, repsPerTask, rng, resamples = 1000, maxFalseRate = 0.10, ruleVersion = DECISION_RULE_VERSION } = {}) {
  return aaCalibration(x0PairedPercents, { nTasks, perTaskReps: repsPerTask, reps: repsPerTask, rng, resamples, maxFalseRate, ruleVersion })
}

function sdOf(values) {
  if (values.length < 2) return null
  const m = values.reduce((s, v) => s + v, 0) / values.length
  return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / (values.length - 1))
}

/** Пороги pairedPercent-правил EXPERIMENTS, на которых калибруется X0. */
export const AA_DEFAULT_THRESHOLDS = [-5, -10, -15, -20, -25, -30]

/**
 * Ревизия №1/№7: класс прогона. success = только verify (результат задачи).
 *  ok      — задача решена;
 *  timeout — таймаут адаптера (цензура);
 *  infra   — нет метрик или финальный ход оборван (нет done / turnOutcome=error:
 *            429/503 провайдера, обрыв SSE, перезапуск хаба) — повтор, в метрику
 *            не идёт; это цензурированное наблюдение, не провал модели;
 *  config  — рука не доставлена (Д16);
 *  harness — баг хаба/стенда (рекурсия, TypeError) — в метрику не идёт;
 *  model   — ход завершён штатно, verify не прошёл.
 */
export function classifyRun({ timedOut = false, noMetrics = false, configMismatch = null, success = false, harnessBug = false, truncated = false, schemaBroken = false } = {}) {
  if (timedOut) return "timeout"
  if (noMetrics) return "infra"
  // Метрики нарушили схему (bench/schemas.mjs): считать по ним нельзя, даже
  // если задача решена — это дефект стенда, не наблюдение.
  if (schemaBroken) return "harness"
  if (configMismatch) return "config"
  if (success) return "ok"
  if (harnessBug) return "harness"
  if (truncated) return "infra"
  return "model"
}

/** Классы, чьи прогоны НЕ входят в метрики и при --resume переснимаются. */
export const NON_MEASUREMENT_CLASSES = new Set(["infra", "timeout", "harness", "config"])
/** Прогон годится в метрику экономии (все исходы задачи, не только успехи — Д17). */
export function isMeasurementRun(run) {
  return !NON_MEASUREMENT_CLASSES.has(run?.failureClass)
}

/**
 * Ревизия №5: попадания в кэш у автопродолжений — ПУЛ по запросам
 * kind=auto-continuation с весом по токенам (Σ cacheRead / Σ input), по
 * каждой руке и по задачам; затем разность B−A по задачам с бутстрепом.
 * Прежняя метрика (медиана по B доли запросов с cacheRead > 0) не имела
 * контроля, была бинарной и взвешивала задачи по числу прогонов.
 */
export function continuationCacheStats(runs, { knownCacheProviders = null, resamples = 2000, rng = Math.random, ruleVersion = DECISION_RULE_VERSION } = {}) {
  const arms = { A: { read: 0, input: 0, requests: 0, tasks: new Set() }, B: { read: 0, input: 0, requests: 0, tasks: new Set() } }
  const perTask = {}
  for (const run of runs) {
    if (!isMeasurementRun(run) || !arms[run.arm]) continue
    const usage = Array.isArray(run.metrics?.requestUsage) ? run.metrics.requestUsage : []
    for (const r of usage) {
      if (r.kind !== "auto-continuation") continue
      if (knownCacheProviders && !(r.providerId && knownCacheProviders.includes(r.providerId))) continue
      const input = Number(r.input) || 0, read = Number(r.cacheRead) || 0
      if (input <= 0) continue
      const arm = arms[run.arm]
      arm.read += read; arm.input += input; arm.requests++; arm.tasks.add(run.task)
      const t = (perTask[run.task] ??= { A: { read: 0, input: 0 }, B: { read: 0, input: 0 } })
      t[run.arm].read += read; t[run.arm].input += input
    }
  }
  const rate = a => a.input > 0 ? a.read / a.input : null
  const diffs = Object.values(perTask).filter(t => t.A.input > 0 && t.B.input > 0).map(t => t.B.read / t.B.input - t.A.read / t.A.input)
  const boot = diffs.length ? decisionCI(diffs, { ruleVersion, resamples, rng, statistic: values => values.reduce((s, v) => s + v, 0) / values.length }) : { lower: null, upper: null }
  const summary = a => ({ rate: rate(a), requests: a.requests, tasks: a.tasks.size, cacheRead: a.read, input: a.input })
  return { A: summary(arms.A), B: summary(arms.B), ruleVersion: decisionRule(ruleVersion).version, pairedTasks: diffs.length, meanDiff: diffs.length ? diffs.reduce((s, v) => s + v, 0) / diffs.length : null, diffLower: boot.lower, diffUpper: boot.upper }
}

/**
 * S21, Д19 п.2: предрегистрация мощности. Мощность правила «верх CI < 0 и
 * медиана ≤ порога» при истинном эффекте effectPercent, по дисперсии X0
 * (задаётся как sd log-разностей). Если мощность < 0,8 при nMax повторов —
 * эксперимент не запускается (reasonCode: "underpowered").
 */
export function plannedPower(effectPercent, thresholdPercent, sdLog, { nTasks = 10, reps = 3, resamples = 400, rng = Math.random, ruleVersion = DECISION_RULE_VERSION } = {}) {
  // симуляция: истинный эффект в лог-шкале, шум sdLog
  const effectLog = Math.log(1 + effectPercent / 100); void thresholdPercent

  let accepted = 0
  for (let r = 0; r < resamples; r++) {
    const percents = []
    for (let t = 0; t < nTasks; t++) {
      const diff = effectLog + sdLog * normalQuantile(rng())
      percents.push((Math.exp(diff) - 1) * 100)
    }
    const decision = economyDecision(percents, thresholdPercent, { resamples: 200, rng, minTasks: 4, ruleVersion })
    if (decision.status === "принято") accepted++
  }
  return accepted / resamples
}

/** Обратная Φ (аппроксимация Морри) для симуляции мощности. */
function normalQuantile(p) {
  if (p <= 0) return -5
  if (p >= 1) return 5
  // Беcли-Кларк не нужен: достаточно рациональной аппроксимации
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00]
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01]
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00]
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00]
  const pLow = 0.02425
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p))
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  }
  if (p <= 1 - pLow) {
    const q = p - 0.5
    const r = q * q
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  }
  const q = Math.sqrt(-2 * Math.log(1 - p))
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
}

/**
 * Эффективные оплачиваемые входные токены (ТЗ §8.3 "Главная метрика"):
 * некэшированный вход + запись в кэш × k_w + чтение из кэша × k_r.
 * Коэффициенты — per-provider (конфиг), а не захардкожены: provider.cache
 * отсутствует/null → k_w = k_r = 1 (провайдер без кэша префикса — чтение и
 * запись в кэш для него не отличаются по цене от обычного входа; метрика
 * вырождается в обычные входные токены, как и требует протокол §8.3:
 * "Метрики кэша считаются только на первом[провайдере]").
 */
export function effectivePaidInputTokens(usage, provider) {
  const input = usage?.inputTokens, read = usage?.cacheReadInputTokens ?? 0, write = usage?.cacheCreationInputTokens ?? 0
  if (!Number.isFinite(input)) return null
  if (!Number.isFinite(read) || !Number.isFinite(write) || read + write > input) return null
  const kw = provider?.cache?.write?.k ?? 1
  const kr = provider?.cache?.read?.k ?? 1
  const uncached = input - read - write
  if (uncached < 0) return null
  return uncached + write * kw + read * kr
}

/**
 * S21, Д8: эффективные токены по ФАКТИЧЕСКИМУ провайдерам запросов прогона.
 * Дефект s20: коэффициенты брались у провайдера ИЗ КОНФИГА, а ходы реально
 * обслуживала ротация (nvidia-заместитель) — все result.json несли
 * коэффициенты google (k_r=0,1) при фактически обслуживавшем nvidia
 * (без кэша): effectiveInputTokens занижался в разы.
 * metrics.servedBy — [{providerId, model, requests}] из события request-usage
 * (см. bench/hub-agent-metrics.mjs servedByList). Смешение провайдеров внутри
 * одного прогона честно помечается mixed: true — пара исключается из
 * сравнения (served-by-mismatch, Д9): сравнивать экономию при разных тарифах
 * бессмысленно.
 */
export function effectivePaidInputTokensServed(usage, providers) {
  const servedBy = usage?.servedBy
  if (!Array.isArray(servedBy) || !servedBy.length) {
    // Д8 п.2: servedBy не собран (старый прогон/событие не пришло) — честный
    // null, а не «коэффициенты из конфига» (s20 молча использовал конфиг).
    return { value: null, mixed: false, servedIds: [] }
  }
  const ids = [...new Set(servedBy.map(s => s.providerId))]
  const mixed = ids.length > 1
  // доминирующий провайдер по числу запросов (при смешении — для отчёта;
  // значение будет отброшено как mismatch)
  const byRequests = new Map(servedBy.map(s => [s.providerId, (servedBy.filter(x => x.providerId === s.providerId).reduce((n, x) => n + x.requests, 0))]))
  const dominant = [...byRequests.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ids[0]
  const provider = providers.find(p => p.id === dominant)
  if (!provider) return { value: null, mixed, servedIds: ids }
  return { value: effectivePaidInputTokens(usage, provider), mixed, servedIds: ids }
}

/**
 * S21, Д9: классификация ПАРЫ (task, rep) по провайдерам рук. Пара валидна,
 * только если ОБЕ руки обслужены заявленным провайдером (expectedProviderId)
 * одним и тем же. Ротация, уводившая одну руку на заместителя, обесценивает
 * сравнение — s20 этого не проверял и молча сравнивал несравнимое.
 */
export function servedByMismatch(pairA, pairB, expectedProviderId) {
  const idsOf = run => Array.isArray(run?.metrics?.servedBy) ? [...new Set(run.metrics.servedBy.map(s => s.providerId))] : []
  const a = idsOf(pairA), b = idsOf(pairB)
  const ok = a.length === 1 && b.length === 1 && a[0] === b[0] && a[0] === expectedProviderId
  return { ok, a, b, expectedProviderId }
}

/**
 * S21, Д22: предусловия эксперимента по ФАКТИЧЕСКИМУ провайдеру/модели.
 * Требования заявляются в EXPERIMENTS[].requires (п.1 ниже): promptCache —
 * методика про кэш префикса (X1/X8/X9): провайдер без кэша не может ни
 * показать экономию, ни опровергнуть её → reasonCode "not-applicable-model",
 * а не «нужно больше данных»; reasoningEffort — методика про усилие
 * рассуждений (X7 phase-effort): если фактическая модель не принимает
 * reasoningEffort (effortSupported=false во всех request-usage), эксперимент
 * не запускается вовсе.
 */
export function experimentRequiresCheck(requires, { provider, effortSupported }) {
  if (!requires) return { ok: true, reasonCode: null }
  if (requires.promptCache && !provider?.supportsCache) {
    return { ok: false, reasonCode: "not-applicable-model", reason: `требуется провайдер с кэшем префикса, фактический ${provider?.id ?? "?"} — без кэша (Д22)` }
  }
  if (requires.reasoningEffort && effortSupported === false) {
    return { ok: false, reasonCode: "not-applicable-model", reason: "фактическая модель не принимает reasoningEffort (Д22)" }
  }
  return { ok: true, reasonCode: null }
}

/** Выходные + reasoning токены отдельно от входных (ТЗ §8.3 "выходные и reasoning-токены считаются отдельно"). */
export function outputPlusReasoningTokens(usage) {
  const out = usage?.outputTokens, reasoning = usage?.reasoningTokens ?? 0
  if (!Number.isFinite(out)) return null
  return out + (Number.isFinite(reasoning) ? reasoning : 0)
}

/** Доля неудачных правок из счётчиков toolCalls/failedEdits hub-agent.mjs (ARCH7 7.7 расширение). */
export function failedEditRate(usage) {
  const failed = usage?.failedEdits, calls = usage?.toolCalls
  if (!Number.isFinite(failed) || !Number.isFinite(calls) || calls <= 0) return null
  return failed / calls
}

/** Достаёт из метрик run значение конкретной метрики по её ключу (единая точка для всех правил). */
export function extractMetric(usage, provider, metricKey) {
  switch (metricKey) {
    case "effectiveInputTokens": return effectivePaidInputTokens(usage, provider)
    case "outputPlusReasoningTokens": return outputPlusReasoningTokens(usage)
    case "failedEditRate": return failedEditRate(usage)
    case "explorationCallsBeforeFirstEdit": return Number.isFinite(usage?.explorationCallsBeforeFirstEdit) ? usage.explorationCallsBeforeFirstEdit : null
    case "rereads": return Number.isFinite(usage?.rereads) ? usage.rereads : null
    case "iterations": return Number.isFinite(usage?.iterations) ? usage.iterations : null
    case "guardViolations": return Number.isFinite(usage?.guardViolations) ? usage.guardViolations : null
    case "continuationCacheHitRate": return Number.isFinite(usage?.continuationCacheHitRate) ? usage.continuationCacheHitRate : null
    case "verifyOutputTokens": return Number.isFinite(usage?.verifyOutputTokens) ? usage.verifyOutputTokens : null
    default: return null
  }
}

/* ------------------------------------------------------------------------ *
 * decideExperiment — применяет rule.kind эксперимента (см. EXPERIMENTS     *
 * выше) к уже посчитанным парным сравнениям. На входе — агрегаты по        *
 * задачам (медиана по 3 повторам на задачу и руку, ТЗ §8.3), не сырые      *
 * прогоны: агрегацию делает scripts/arch7-live-ab.mjs (reps -> perTaskMedian) *
 * по ОДНОЙ и ТОЙ ЖЕ функции для dry и живых данных.                        *
 *
 * Общие поля во входе `ctx`:
 *   medianA, medianB        — { [task]: число } основной метрики
 *   solvedByTaskA/B         — { [task]: 0..reps } число успешных повторов
 *   totalTasks              — размер набора задач протокола
 *   groupOfTask             — { [task]: 'short'|'long'|'stress'|'cmd' }
 *   extra                   — { guardViolations, continuationCacheHitRate,
 *                               secondaryMedianA/B для доп. метрики } —
 *                               опционально, зависит от rule
 *   resamples, rng          — параметры бутстрепа (из CLI)
 * ------------------------------------------------------------------------ */
export function decideExperiment(experiment, ctx) {
  const { rule } = experiment
  const quality = qualityNonRegression(ctx.solvedByTaskA, ctx.solvedByTaskB, ctx.totalTasks)
  const ruleVersion = decisionRule(ctx.ruleVersion ?? DECISION_RULE_VERSION).version
  const base = { id: experiment.id, methodology: experiment.methodology, quality, ruleVersion }

  const economyOn = (medianA, medianB, percent, opts = {}) => {
    const { percents, usedTasks, skipped } = pairedPercentsByTask(medianA, medianB)
    const decision = economyDecision(percents, percent, { resamples: ctx.resamples, rng: ctx.rng, minTasks: opts.minTasks, interimStrict: ctx.interimStrict === true, ruleVersion })
    return { ...decision, usedTasks, skipped }
  }

  const scoped = (medianA, medianB) => {
    if (!rule.scope || rule.scope === "all") return { medianA, medianB }
    const tasks = Object.keys(medianA).filter(t => (ctx.groupOfTask?.[t] ?? t) === rule.scope)
    return { medianA: Object.fromEntries(tasks.map(t => [t, medianA[t]])), medianB: Object.fromEntries(tasks.map(t => [t, medianB[t]])) }
  }

  switch (rule.kind) {
    case "pairedPercent": {
      const { medianA, medianB } = scoped(ctx.medianA, ctx.medianB)
      const economy = economyOn(medianA, medianB, rule.percent)
      let status = economy.status
      const guardOk = rule.requireZero ? (ctx.extra?.[rule.requireZero] ?? 0) === 0 : true
      const secondaryGuardOk = rule.guardMetricKey ? !(ctx.extra?.secondaryWorsened === true) : true
      if (status === "принято" && (!quality.ok || !guardOk || !secondaryGuardOk)) status = "удалено"
      return { ...base, status, economy, guardOk, secondaryGuardOk, note: rule.frameOnly ? "справочно: рамка стоимость/качество, решение по оси не выносится" : rule.removalMeaning && status === "удалено" ? rule.removalMeaning : undefined }
    }
    case "splitTaskGroups": {
      const perGroup = {}
      let allOk = true
      for (const g of rule.groups) {
        const tasksInGroup = Object.keys(ctx.medianA).filter(t => g.match(t, ctx.groupOfTask?.[t]))
        const medianA = Object.fromEntries(tasksInGroup.map(t => [t, ctx.medianA[t]]))
        const medianB = Object.fromEntries(tasksInGroup.map(t => [t, ctx.medianB[t]]))
        const economy = economyOn(medianA, medianB, g.percent, { minTasks: g.minTasks ?? 4 })
        perGroup[g.label] = economy
        if (economy.status !== "принято") allOk = false
      }
      const anyInsufficient = Object.values(perGroup).some(e => e.status === "нужно больше данных")
      const status = anyInsufficient ? "нужно больше данных" : allOk && quality.ok ? "принято" : "удалено"
      return { ...base, status, perGroup }
    }
    case "nonInferiorityPlusPercent": {
      const economy = economyOn(ctx.medianA, ctx.medianB, rule.percent)
      const status = economy.status === "принято" && quality.ok ? "принято" : economy.status === "нужно больше данных" ? "нужно больше данных" : "удалено"
      return { ...base, status, economy }
    }
    case "rateThreshold": {
      // Ревизия №4/№5: вердикт только при достаточном числе продолжений в
      // КАЖДОЙ руке и сравнении с контролем A. Принято: пул B ≥ minRate и
      // CI разности B−A по задачам выше 0 (методика даёт прирост, а не
      // свойство провайдера). Удалено: пул B < minRate и CI разности ≤ 0
      // целиком (прироста нет). Иначе — нужно больше данных.
      const stats = ctx.extra?.continuationCache ?? null
      const minRequests = rule.minContinuations ?? 20, minTasks = rule.minTasks ?? 4
      if (!stats) return { ...base, status: "нужно больше данных", reasonCode: "no-control", reason: `нет пула ${rule.metricKey} по обеим рукам (continuationCacheStats)` }
      const rate = stats.B.rate
      if (stats.A.requests < minRequests || stats.B.requests < minRequests || stats.pairedTasks < minTasks) {
        return { ...base, status: "нужно больше данных", reasonCode: "no-continuations", reason: `продолжений A=${stats.A.requests}, B=${stats.B.requests} (нужно ≥ ${minRequests} в каждой руке), парных задач ${stats.pairedTasks} (нужно ≥ ${minTasks})`, rate, minRate: rule.minRate, continuationCache: stats }
      }
      // Ревизия методик 2026-12-04: попадания в кэш — не цель сами по себе;
      // продолжение, оплаченное ростом эффективных токенов сверх допуска, не принимается.
      const secondaryGuardOk = rule.guardMetricKey ? !(ctx.extra?.secondaryWorsened === true) : true
      const accepted = rate >= rule.minRate && stats.diffLower !== null && stats.diffLower > 0 && secondaryGuardOk
      const removed = (rate < rule.minRate && stats.diffUpper !== null && stats.diffUpper <= 0) || !secondaryGuardOk
      const status = accepted ? "принято" : removed ? "удалено" : "нужно больше данных"
      const reasonCode = accepted ? "accepted" : removed ? "no-gain" : "inconclusive-ci"
      return { ...base, status, reasonCode: !secondaryGuardOk ? "token-guard" : reasonCode, rate, minRate: rule.minRate, continuationCache: stats, secondaryGuardOk }
    }
    case "freezeOrRemove": {
      // X9: metric/scope — «токены и доля решённых НА LONG-ЗАДАЧАХ» (ТЗ §8.3) —
      // экономия считается только на задачах группы long, не на всём наборе.
      const { medianA, medianB } = scoped(ctx.medianA, ctx.medianB)
      const economy = economyOn(medianA, medianB, rule.percent)
      // X9: экономия >= порога (по модулю) И не-ухудшение -> оставить включённым
      // (методика уже принята на оффлайн-замере — живой A/B лишь подтверждает);
      // иначе — удалить (порог сформулирован в ТЗ как "удалить при экономии < X%").
      const status = economy.status === "нужно больше данных" ? "нужно больше данных" : economy.status === "принято" && quality.ok ? "принято" : "удалено"
      return { ...base, status, economy }
    }
    case "aaCalibration": {
      // S21, Д17 (X0): НЕ вердикт по методике, а калибровка стенда на
      // одинаковых руках. «принято» = правила калиброваны (FP <= 10 %),
      // «удалено» = rule-uncalibrated (правила не используются в раунде),
      // «нужно больше данных» = пар мало. Числа — в ctx.extra.aaCalibration
      // (считает вызывающий: scripts/arch7-live-ab.mjs, см. aaCalibration()).
      const cal = ctx.extra?.aaCalibration ?? null
      if (!cal || cal.n === 0) return { ...base, status: "нужно больше данных", reasonCode: "insufficient-pairs", reason: "нет валидных A/A-пар для калибровки" }
      const status = cal.pass ? "принято" : "удалено"
      const reasonCode = cal.pass ? "accepted" : "rule-uncalibrated"
      return { ...base, status, reasonCode, aaCalibration: cal, note: "X0 — калибровка стенда, не вердикт по методике" }
    }
    default:
      return { ...base, status: "нужно больше данных", reason: `неизвестный rule.kind: ${rule.kind}` }
  }
}

/* ------------------------------------------------------------------------ *
 * S21, Д16 (X12): ожидаемый режим контекста руки по MCP_BENCH_MODE.        *
 * Правило ОБЯЗАНО совпадать с переключателем клиента bench/hub-agent.mjs:  *
 * `tokenEconomy: MCP_BENCH_MODE !== 'quality'` → хаб (policy/mode.ts)      *
 * даёт context "economy" при tokenEconomy=true, иначе "quality".           *
 * Баг 2026-12-05 (dahl): стенд ждал economy только при MCP_BENCH_MODE="E", *
 * а конфиги X12 задают "quality"/"economy" → рука B (economy) ложно        *
 * считалась «ожидает quality» → config-invalid после 2 прогонов.           *
 * ------------------------------------------------------------------------ */
export function expectedContextMode(armMode) {
  if (armMode == null || armMode === "") return null
  return armMode === "quality" ? "quality" : "economy"
}

/* ------------------------------------------------------------------------ *
 * S21, Д6: у X9 (scope "long") в наборе ≥ 6 long-задач. В основном         *
 * прогоне — отказ; в --recompute (набор диктуют старые данные) и в         *
 * --smoke (health-gate: 1 задача, проверка стенда, не замер) —             *
 * предупреждение. Баг 2026-12-05 (dahl): health-gate X9 (--smoke,          *
 * context-cache) падал на Д6 каждый раз → очередь крутила gate 60 раз.     *
 * Возврат: null | { level: "warn"|"error", message }.                      *
 * ------------------------------------------------------------------------ */
export function scopeTaskCountCheck(experimentId, tasks, { smoke = false, recompute = false } = {}) {
  if (!experimentId?.startsWith("X9")) return null
  const longCount = tasks.filter(t => t.group === "long").length
  if (longCount >= 6) return null
  const message = `S21 Д6: X9 требует ≥ 6 long-задач (scope правила), в наборе ${longCount}`
  return { level: smoke || recompute ? "warn" : "error", message }
}

/**
 * 2026-12-05: гейт калибровки (чистая функция; обёртка в arch7-live-ab.mjs
 * читает файлы). Вердикт «принято»/«удалено» не-X0 эксперимента остаётся,
 * только если A/A-правило откалибровано. Если доступны A/A-пары X0
 * (X0.runs.json), калибровка пересчитывается под ФАКТИЧЕСКИЕ задачи и повторы
 * эксперимента (calibrationForExperiment); иначе — прежний pass из
 * X0.result.json. Иначе — «нужно больше данных», reasonCode rule-uncalibrated.
 */
export function calibrationGateDecision({ experimentId, decision, x0Result = null, x0PairedPercents = null, expRuns = [], rng = Math.random, allowUncalibrated = false, file = null, ruleVersion = null } = {}) {
  if (experimentId === "X0" || decision.status === "нужно больше данных") return decision
  if (allowUncalibrated) return { ...decision, calibration: "bypassed (--allow-uncalibrated)" }
  // 2026-12-05: калибровка обязана быть посчитана ТЕМ ЖЕ правилом, что решение.
  // Версия решения — из decision (decideExperiment пишет ruleVersion), иначе
  // аргумент, иначе текущая. Записанная калибровка X0 без ruleVersion — v1.
  const rv = decisionRule(decision.ruleVersion ?? decision.economy?.ruleVersion ?? ruleVersion ?? DECISION_RULE_VERSION).version
  const storedRaw = x0Result?.aaCalibration ?? x0Result?.decision?.aaCalibration ?? null
  const stored = storedRaw && (storedRaw.ruleVersion ?? 1) === rv ? storedRaw : null
  let cal = stored, scope = storedRaw && !stored ? `X0 as recorded is rule v${storedRaw.ruleVersion ?? 1}, decision rule v${rv}` : "X0 as recorded"
  if (Array.isArray(x0PairedPercents) && x0PairedPercents.length >= 4 && expRuns.length) {
    const per = {}
    for (const r of expRuns) {
      if (!isMeasurementRun(r)) continue
      const t = (per[r.task] ??= { A: 0, B: 0 }); t[r.arm === "A" ? "A" : "B"]++
    }
    const used = decision.economy?.usedTasks ?? Object.keys(per)
    const counts = used.map(t => Math.min(per[t]?.A ?? 0, per[t]?.B ?? 0)).filter(n => n > 0)
    if (counts.length) {
      const repsPerTask = Math.min(...counts)
      cal = calibrationForExperiment(x0PairedPercents, { nTasks: counts.length, repsPerTask, rng, ruleVersion: rv })
      scope = `X0 A/A recomputed for ${counts.length} tasks x ${repsPerTask} reps`
    }
  }
  if (cal?.pass === true && typeof cal.perThreshold === "object") return { ...decision, calibration: { file, scope, ruleVersion: rv, aaFalsePositiveRateEconomy: cal.aaFalsePositiveRateEconomy, sampleSize: cal.sampleSize, perTaskReps: cal.perTaskReps ?? 1 } }
  return { status: "нужно больше данных", reasonCode: "rule-uncalibrated", ruleVersion: rv, reason: cal ? `X0: правила не откалиброваны (FP=${cal.aaFalsePositiveRateEconomy ?? "?"}; rule v${rv}; ${scope})` : `нет калибровки X0 правилом v${rv} (${file}${storedRaw ? `; ${scope}` : ""})`, uncalibratedDecision: decision, id: decision.id, methodology: decision.methodology, quality: decision.quality, calibrationTried: cal ? { scope, ruleVersion: rv, aaFalsePositiveRateEconomy: cal.aaFalsePositiveRateEconomy, sampleSize: cal.sampleSize, perTaskReps: cal.perTaskReps ?? 1 } : null }
}

/**
 * 2026-12-05: добор повторов (AB_REPS в ab-klio-matrix). Готовый result.json
 * переоткрывается для --resume, только если в runs.json нет всех слотов
 * задача×рука×повтор < targetReps И эксперимент не остановлен окончательно.
 * Окончательные стопы (budget-loop-guard, config-invalid, откалиброванный
 * decision-early-stop) не переоткрываются — иначе цепочка зациклится.
 * decision-early-stop с финальным rule-uncalibrated — не решение, переоткрываем.
 */
export function repsTopUpNeeded(result, runs, targetReps) {
  const R = Math.floor(Number(targetReps))
  if (!Number.isFinite(R) || R < 1 || !result) return false
  const se = result.stoppedEarly
  if (se && !(se.reason === "decision-early-stop" && result.decision?.reasonCode === "rule-uncalibrated")) return false
  const tasks = [...new Set((runs ?? []).map(r => r.task))]
  if (!tasks.length) return false
  const have = new Set((runs ?? []).map(r => `${r.task}|${r.arm}|${r.rep}`))
  for (const t of tasks) for (const arm of ["A", "B"]) for (let rep = 0; rep < R; rep++) if (!have.has(`${t}|${arm}|${rep}`)) return true
  return false
}

/* ------------------------------------------------------------------------ *
 * S22 (X11 тихая проверка): verifyOutputTokens считается по блокам          *
 * «[хук Post…: команда] вывод», которые хаб дописывает к результату         *
 * инструмента (lib/mcp-hub/pipeline/hooks.ts, hookOutcomeOf). Пустой вывод  *
 * при коде 0 хаб НЕ дописывает вовсе — молчащая при успехе команда          *
 * (`xargs node --check`) давала verifyOutputTokens = 0 у ОБЕИХ рук во всех  *
 * 60 klio-прогонах X11 при доставленных хуках (effective-config.hooks), и   *
 * эксперимент «нужно больше данных / insufficient-pairs» ничего не мерил.   *
 * Предохранитель: до запуска каждая команда Post-хука рук прогоняется в     *
 * временном git-репозитории с ВАЛИДНОЙ правкой .mjs — вывод обязан быть     *
 * непустым (иначе метрика недостижима, как в s20 Д4).                       *
 * ------------------------------------------------------------------------ */

/** Команды Post-хуков (PostToolUse/PostToolBatch) из JSON MCP_BENCH_HOOKS. */
export function postHookCommands(hooksJson) {
  if (!hooksJson) return []
  const hooks = typeof hooksJson === "string" ? JSON.parse(hooksJson) : hooksJson
  const out = []
  for (const event of ["PostToolUse", "PostToolBatch"]) {
    for (const group of hooks?.[event] ?? []) for (const hook of group?.hooks ?? []) if (hook?.type === "command" && typeof hook.command === "string") out.push({ event, command: hook.command })
  }
  return out
}

/**
 * Прогоняет команду хука так же, как хаб (sh -c, cwd = каталог проекта) в
 * свежем git-репозитории с закоммиченным a.mjs, изменённым валидно
 * (broken=false) или с синтаксической ошибкой (broken=true).
 * Возвращает { stdout, stderr, exitCode } (stdout/stderr — trim, как у хаба).
 */
export async function probeHookCommand(command, { broken = false } = {}) {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { spawnSync } = await import("node:child_process")
  const dir = mkdtempSync(join(tmpdir(), "ab-hook-probe-"))
  try {
    const git = args => spawnSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "probe", GIT_AUTHOR_EMAIL: "probe@example.invalid", GIT_COMMITTER_NAME: "probe", GIT_COMMITTER_EMAIL: "probe@example.invalid" }, encoding: "utf8" })
    writeFileSync(join(dir, "a.mjs"), "export const a = 1\n")
    for (const args of [["-c", "init.defaultBranch=main", "init", "--quiet"], ["add", "."], ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "user.name=probe", "-c", "user.email=probe@example.invalid", "commit", "--no-verify", "-qm", "probe"]]) {
      const r = git(args)
      if (r.status !== 0) throw new Error(`probeHookCommand: git ${args.join(" ")}: ${r.stderr}`)
    }
    writeFileSync(join(dir, "a.mjs"), broken ? "export const a = (\n" : "export const a = 2\n")
    const r = spawnSync(command, { shell: true, cwd: dir, encoding: "utf8", timeout: 60_000 })
    return { stdout: String(r.stdout ?? "").trim(), stderr: String(r.stderr ?? "").trim(), exitCode: r.status }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Для метрики verifyOutputTokens: у каждой руки должен быть Post-хук, и
 * каждая его команда должна давать непустой вывод и при успехе, и при
 * ошибке синтаксиса. Возвращает список проблем ([] — конфиг годен).
 */
export async function verifyHookCommandsObservable(config) {
  const problems = []
  for (const arm of ["A", "B"]) {
    const commands = postHookCommands(config?.arms?.[arm]?.env?.MCP_BENCH_HOOKS)
    if (!commands.length) { problems.push(`рука ${arm}: нет Post-хука в MCP_BENCH_HOOKS`); continue }
    for (const { event, command } of commands) {
      for (const broken of [false, true]) {
        const r = await probeHookCommand(command, { broken })
        if (!r.stdout && !r.stderr) problems.push(`рука ${arm} (${event}): команда проверки молчит при ${broken ? "синтаксической ошибке" : "успешной правке"} — хаб не допишет вывод хука, verifyOutputTokens будет 0: ${command}`)
      }
    }
  }
  return problems
}

/* ------------------------------------------------------------------------ *
 * X17 drex-context-controller (2026-12-05): проверка доставки руки и сводка *
 * (токены LLM на решённую задачу, стоимость/латентность Drex — отдельно).  *
 * ------------------------------------------------------------------------ */
/** Расхождение доставки руки X17 или null. Рука с MCP_BENCH_DREX=1 обязана нести metrics.drex.enabled. */
export function verifyDrexArmDelivery(armEnv, metrics, arm) {
  const wants = armEnv?.MCP_BENCH_DREX === "1"
  const warm = armEnv?.MCP_BENCH_INDEX_WARM === "1"
  if (!wants && !warm) return null
  if (!metrics || metrics.inputTokens == null) return null // нет метрик — это infra, не config
  const d = metrics.drex
  if (!d) return `рука ${arm} (X17): metrics.drex отсутствует — клиент бенча без контроллера/прогрева индекса`
  if (wants && d.enabled !== true) return `рука ${arm} (X17): MCP_BENCH_DREX=1, но контроллер Drex не отработал`
  if (!wants && d.enabled === true) return `рука ${arm} (X17): контроллер Drex сработал в контрольной руке`
  return null
}
/** Прогон руки B без пакета из-за недоступности Drex/индекса (fallback) — не измерение методики. */
export function isDrexFallbackRun(run) {
  return run?.arm === "B" && run?.metrics?.drex?.enabled === true && run.metrics.drex.fallback === true
}
/** Порог «пакет пуст во всех прогонах»: столько подряд прогонов руки B без пакета → config-invalid. */
export const DREX_EMPTY_STOP_RUNS = 4
export function drexEmptyStreak(runs) {
  let n = 0
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i]
    if (r.arm !== "B") continue
    if (r.metrics?.drex?.enabled === true && (r.metrics.drex.packetTokens ?? 0) === 0) n++
    else break
  }
  return n
}
const med = values => { const v = values.filter(Number.isFinite).sort((a, b) => a - b); return v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null }
/**
 * X17/X18: токены LLM на решённую задачу и доля успеха по рукам (только измерительные прогоны).
 * @returns {Record<"A" | "B", { runs: number, solved: number, successRate: number | null, llmTotalTokens: number, totalTokensPerSolvedTask: number | null }>}
 */
export function armTokenSummary(runs) {
  /** @type {any} */
  const arms = {}
  for (const arm of ["A", "B"]) {
    const rs = runs.filter(r => r.arm === arm && isMeasurementRun(r))
    const tokens = rs.reduce((sum, r) => sum + (r.metrics?.llmTotalTokens ?? ((r.metrics?.inputTokens ?? 0) + (r.metrics?.outputTokens ?? 0))), 0)
    const solved = rs.filter(r => r.success).length
    arms[arm] = { runs: rs.length, solved, successRate: rs.length ? Math.round((solved / rs.length) * 1000) / 1000 : null, llmTotalTokens: tokens, totalTokensPerSolvedTask: solved ? Math.round(tokens / solved) : null }
  }
  return arms
}
/** Сводка X17: armTokenSummary + Drex отдельно (стоимость/латентность/маршруты). */
export function drexArmSummary(runs) {
  const arms = armTokenSummary(runs)
  const b = runs.filter(r => r.arm === "B" && r.metrics?.drex?.enabled === true)
  const routes = { packet: 0, hint: 0, none: 0 }
  for (const r of b) routes[r.metrics.drex.route] = (routes[r.metrics.drex.route] ?? 0) + 1
  const costs = b.map(r => r.metrics.drex.costUsd).filter(Number.isFinite)
  return {
    arms,
    drex: {
      runs: b.length, fallbackRuns: b.filter(r => r.metrics.drex.fallback).length, routes,
      calls: b.reduce((s, r) => s + (r.metrics.drex.calls ?? 0), 0),
      latencyMsMedian: med(b.map(r => r.metrics.drex.latencyMs)),
      costUsd: costs.length ? costs.reduce((s, c) => s + c, 0) : null,
      inputTokens: b.reduce((s, r) => s + (r.metrics.drex.inputTokens ?? 0), 0),
      outputTokens: b.reduce((s, r) => s + (r.metrics.drex.outputTokens ?? 0), 0),
      packetTokensMedian: med(b.map(r => r.metrics.drex.packetTokens)),
      filesSelectedMedian: med(b.map(r => r.metrics.drex.filesSelected)),
      sufficiencyMedian: med(b.map(r => r.metrics.drex.sufficiency)),
    },
  }
}

/* ------------------------------------------------------------------------ *
 * 2026-12-05: манипуляционная проверка СРАБАТЫВАНИЯ методики (activation).  *
 * Доставка флага (effective-config) не гарантирует, что методика сработала: *
 * аудит klio показал A/A-прогоны с доставленным флагом (X2 — схемы ни разу  *
 * не превысили порог 10K, X14 — 0 компакций, X11 — verifyOutputTokens = 0). *
 * Хаб испускает событие method-activation (lib/mcp-hub/agent/core/          *
 * method-activations.ts), bench/hub-agent-metrics.mjs копит их и выводит    *
 * script-tools/structural-grep/patch-syntax-check/hook-verify из tool-end   *
 * в metrics.methodActivations. Эксперимент с полем activation получает      *
 * вердикт только если рука B срабатывала в доле ≥ minShare измеренных       *
 * прогонов; 0 активаций — эксперимент недействителен (activation-missing).  *
 * ------------------------------------------------------------------------ */

/** Ранняя остановка: столько первых измеренных прогонов руки B без единой активации → activation-missing. */
export const ACTIVATION_PROBE_RUNS = 10

/** Сумма активаций методики (по любому из имён) в метриках одного прогона. */
export function runActivationCount(metrics, names) {
  const acts = metrics?.methodActivations
  if (!acts || typeof acts !== "object") return 0
  return names.reduce((sum, name) => sum + (Number.isFinite(acts[name]) ? acts[name] : 0), 0)
}

/**
 * Сводка срабатываний руки B по прогонам эксперимента. null — у эксперимента
 * нет поля activation (проверка не требуется). Учитываются прогоны с метриками
 * (inputTokens != null): infra/config-провалы метрик не несут.
 */
export function activationSummary(experiment, runs) {
  const spec = experiment?.activation
  if (!spec) return null
  const measured = (runs ?? []).filter(r => r.arm === "B" && r.metrics && r.metrics.inputTokens != null)
  const activatedRuns = measured.filter(r => runActivationCount(r.metrics, spec.names) > 0)
  const total = measured.reduce((sum, r) => sum + runActivationCount(r.metrics, spec.names), 0)
  const share = measured.length ? activatedRuns.length / measured.length : null
  const byTask = {}
  for (const r of measured) {
    const t = byTask[r.task] ?? (byTask[r.task] = { runs: 0, activated: 0 })
    t.runs++
    if (runActivationCount(r.metrics, spec.names) > 0) t.activated++
  }
  // Контроль: рука A не должна срабатывать (иначе руки не различаются по методике).
  const armA = (runs ?? []).filter(r => r.arm === "A" && r.metrics && r.metrics.inputTokens != null)
  const armAActivatedRuns = armA.filter(r => runActivationCount(r.metrics, spec.names) > 0).length
  const minShare = spec.minShare ?? 0
  const ok = measured.length > 0 && total > 0 && share >= minShare
  const reason = ok ? null
    : !measured.length ? "нет измеренных прогонов руки B"
    : total === 0 ? `методика ни разу не сработала в руке B (0 активаций ${spec.names.join("/")} на ${measured.length} прогонах) — A/A по факту, вердикт не выносится`
    : `методика сработала в ${activatedRuns.length} из ${measured.length} прогонов руки B (${(share * 100).toFixed(0)} % < порога ${(minShare * 100).toFixed(0)} %) — выборка не измеряет методику`
  return { names: spec.names, minShare, bRuns: measured.length, activatedRuns: activatedRuns.length, total, share, byTask, armAActivatedRuns, ok, reason }
}

/**
 * Применяет проверку срабатывания к решению: при !ok вердикт снимается
 * (status «нужно больше данных», reasonCode activation-missing, invalid: true);
 * исходное решение — в uncheckedDecision. Сводка пишется в решение всегда.
 */
export function applyActivationGate(decision, summary) {
  if (!summary) return decision
  if (summary.ok) return { ...decision, activation: summary }
  return { id: decision.id, methodology: decision.methodology, status: "нужно больше данных", reasonCode: "activation-missing", invalid: true, reason: summary.reason, activation: summary, uncheckedDecision: decision, quality: decision.quality }
}

/** Ранняя остановка: первые ACTIVATION_PROBE_RUNS измеренных прогонов руки B без единой активации. */
export function activationProbeFailed(experiment, runs, probe = ACTIVATION_PROBE_RUNS) {
  const spec = experiment?.activation
  if (!spec) return false
  const measured = (runs ?? []).filter(r => r.arm === "B" && r.metrics && r.metrics.inputTokens != null)
  if (measured.length < probe) return false
  return measured.every(r => runActivationCount(r.metrics, spec.names) === 0)
}
