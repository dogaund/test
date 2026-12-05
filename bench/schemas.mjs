/**
 * Схемы на стыках замера ARCH7: хаб → bench/hub-agent.mjs → metrics.json и
 * *.trajectory.jsonl → реплей / arch7-live-ab.mjs.
 *
 * Зачем: дефекты стенда раз за разом были «тихими» — поле приходило строкой
 * вместо числа (ttftMs = "ttft"), пустым (cost = 0 без тарифа), событие
 * отфильтровывалось (model-call вне KEEP), и правило молча считало по
 * мусору. Здесь каждое поле описано типом и допустимостью null; нарушение —
 * ошибка прогона, а не null в отчёте. Без зависимостей (zod в проекте нет).
 *
 * Тип: "number" (конечное), "int" (целое ≥ 0), "string", "boolean",
 * "object", "array", "rate" (0..1). Суффикс "?" — допускается null.
 */

export const METRICS_SCHEMA = {
  inputTokens: "int?", outputTokens: "int?", reasoningTokens: "int?",
  cacheReadInputTokens: "int?", cacheCreationInputTokens: "int?",
  cost: "number?", iterations: "int?",
  toolCalls: "int", toolNames: "object", requestUsage: "array",
  compressions: "int", emergencyCompressions: "int",
  ttftMs: "int?", durationMs: "int",
  endReason: "string?", failure: "string?",
  explorationCallsBeforeFirstEdit: "int?", failedEdits: "int?",
  guardViolations: "int", continuationCacheHitRate: "rate?", verifyOutputTokens: "int",
  // Ревизия 2026-12-05: необязательны — метрики старых прогонов (чекпойнты, --recompute) их не имеют.
  methodActivations: "object?", preWriteRefusals: "int?", syntaxBrokenWrites: "int?",
  servedBy: "array", effectiveConfig: "object?",
  unknownToolCalls: "object", censored: "boolean?",
  iterationLimit: "int?", doneEvent: "object?",
  transientErrors: "array", turnKinds: "object",
  truncated: "boolean", streamsWithoutDone: "int", benchDeadlineHit: "boolean", eventsIncomplete: "boolean",
  engineRequests: "int",
  weighted_input_cost: "number?", cache_hit_ratio: "rate?", overflow_errors: "int", physical_fail: "int",
  rereads: "int?", filesTouched: "int", compactions_per_task: "int?",
}

export const REQUEST_USAGE_SCHEMA = { kind: "string", providerId: "string", input: "int", cacheRead: "int", cacheWrite: "int" }

/** Поля события траектории, без которых реплей восстанавливает не то. */
export const TRAJECTORY_EVENT_SCHEMA = {
  "model-call": { type: "string", kind: "string", text: "string", toolCalls: "array", requestHash: "string" },
  "tool-start": { type: "string", callId: "string", name: "string", args: "string" },
  "tool-end": { type: "string", callId: "string", name: "string", ok: "boolean", result: "string" },
  "request-usage": { type: "string", kind: "string", providerId: "string", input: "int", cacheRead: "int", cacheWrite: "int" },
  done: { type: "string" },
}

function checkType(value, spec) {
  const nullable = spec.endsWith("?")
  const t = nullable ? spec.slice(0, -1) : spec
  if (value === null || value === undefined) return nullable ? null : "отсутствует"
  switch (t) {
    case "number": return Number.isFinite(value) ? null : `ожидалось число, получено ${JSON.stringify(value)}`
    case "int": return Number.isInteger(value) && value >= 0 ? null : `ожидалось целое ≥ 0, получено ${JSON.stringify(value)}`
    case "rate": return Number.isFinite(value) && value >= 0 && value <= 1 ? null : `ожидалась доля 0..1, получено ${JSON.stringify(value)}`
    case "string": return typeof value === "string" ? null : `ожидалась строка, получено ${typeof value}`
    case "boolean": return typeof value === "boolean" ? null : `ожидалось true/false, получено ${JSON.stringify(value)}`
    case "array": return Array.isArray(value) ? null : `ожидался массив, получено ${typeof value}`
    case "object": return value && typeof value === "object" && !Array.isArray(value) ? null : `ожидался объект, получено ${JSON.stringify(value)}`
    default: return `неизвестный тип схемы ${spec}`
  }
}

function checkShape(obj, schema, where) {
  const errors = []
  for (const [key, spec] of Object.entries(schema)) {
    const e = checkType(obj?.[key], spec)
    if (e) errors.push(`${where}.${key}: ${e}`)
  }
  return errors
}

/**
 * Проверка metrics.json одного прогона. Кроме типов — смысловые инварианты:
 * то, что не может быть null/0, когда ход реально прошёл.
 */
export function validateMetrics(m) {
  const errors = checkShape(m, METRICS_SCHEMA, "metrics")
  if (errors.length) return errors
  m.requestUsage.forEach((r, i) => errors.push(...checkShape(r, REQUEST_USAGE_SCHEMA, `metrics.requestUsage[${i}]`)))
  const finished = !m.truncated && m.doneEvent
  if (finished) {
    if (m.engineRequests < 1) errors.push("metrics.engineRequests: ход завершён, а запросов к модели 0 (request-usage не дошли)")
    if (m.inputTokens === null) errors.push("metrics.inputTokens: ход завершён, а входных токенов нет")
    if (m.endReason === null) errors.push("metrics.endReason: ход завершён без endReason")
    if (m.effectiveConfig === null) errors.push("metrics.effectiveConfig: хаб не прислал эффективную конфигурацию — доставку руки не проверить")
  }
  if (m.iterations !== null && m.engineRequests > 0 && m.iterations < 1) errors.push(`metrics.iterations: ${m.iterations} при ${m.engineRequests} запросах`)
  if (m.ttftMs !== null && m.ttftMs > m.durationMs) errors.push(`metrics.ttftMs ${m.ttftMs} больше длительности прогона ${m.durationMs}`)
  // Стоимость 0 при ненулевом входе — это «нет тарифа», а не бесплатно:
  // правило по стоимости иначе молча считает 0 против 0.
  if (m.cost === 0 && (m.inputTokens ?? 0) > 0 && !m.costFree) errors.push("metrics.cost: 0 при ненулевом входе — у провайдера нет тарифа; задайте тариф или пометьте costFree")
  return errors
}

/**
 * Проверка траектории: строки — JSON, у ключевых событий есть нужные поля,
 * и — если хаб писал model-call — их ровно столько, сколько запросов хода.
 */
export function validateTrajectory(jsonl, { engineRequests = null } = {}) {
  const errors = []
  const lines = jsonl.split("\n").filter(Boolean)
  let modelCalls = 0
  lines.forEach((line, i) => {
    let e
    try { e = JSON.parse(line) } catch { errors.push(`trajectory[${i}]: не JSON`); return }
    const schema = TRAJECTORY_EVENT_SCHEMA[e.type]
    if (schema) errors.push(...checkShape(e, schema, `trajectory[${i}](${e.type})`))
    if (e.type === "model-call") modelCalls++
  })
  if (!lines.length) errors.push("trajectory: пустая")
  if (modelCalls > 0 && engineRequests !== null && modelCalls !== engineRequests) errors.push(`trajectory: model-call ${modelCalls}, а запросов хода ${engineRequests} — сценарий реплея будет неполным`)
  return errors
}
