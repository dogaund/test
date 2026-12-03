export const emptyMetrics = () => ({ inputTokens: null, outputTokens: null, reasoningTokens: null, cacheReadInputTokens: null, cacheCreationInputTokens: null, cost: null, firstRequestCacheShare: null, iterations: null, toolCalls: null, compressions: null, emergencyCompressions: null, apiErrors: null, autoRetries: null, ttftMs: null })
export function parseAgentOutput(text) {
  let result = emptyMetrics(), tokensSeen = false, firstUsage = true
  for (const line of text.split("\n")) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event.type === "metrics" && event.metrics) { result = { ...result, ...event.metrics }; continue }
    if (event.type === "tool_use") result.toolCalls = (result.toolCalls ?? 0) + 1
    const part = event.part ?? event
    if (event.type === "step_finish" && part.tokens) {
      tokensSeen = true
      const t = part.tokens
      for (const [key, value] of Object.entries({ inputTokens: t.input, outputTokens: t.output, reasoningTokens: t.reasoning, cacheReadInputTokens: t.cache?.read, cacheCreationInputTokens: t.cache?.write, cost: part.cost })) if (typeof value === "number" && Number.isFinite(value)) result[key] = (result[key] ?? 0) + value
      result.iterations = (result.iterations ?? 0) + 1
      if (firstUsage && typeof t.input === "number" && typeof t.cache?.read === "number") { result.firstRequestCacheShare = t.input > 0 ? t.cache.read / t.input : 0; firstUsage = false }
    }
  }
  if (tokensSeen && result.inputTokens !== null) result.cacheShare = result.inputTokens > 0 ? (result.cacheReadInputTokens ?? 0) / result.inputTokens : 0
  result.missingMetrics = Object.entries(result).filter(([, value]) => value === null).map(([key]) => key)
  return result
}
export function median(values) { const sorted = values.filter(Number.isFinite).sort((a, b) => a - b); return sorted.length ? sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2 : null }
export function distribution(values) { const valid = values.filter(Number.isFinite); return { median: median(valid), min: valid.length ? Math.min(...valid) : null, max: valid.length ? Math.max(...valid) : null, samples: valid.length } }
