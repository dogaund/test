import type { CapabilityProfile, NormalizedUsage } from "./types"
export type { NormalizedUsage } from "./types"
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
export function detectUsageDialect(value: unknown): CapabilityProfile["usage"]["dialect"] {
  const raw = record(value)
  if ("prompt_cache_hit_tokens" in raw || "prompt_cache_miss_tokens" in raw) return "deepseek"
  if ("cachedContentTokenCount" in raw || "promptTokenCount" in raw) return "gemini"
  if ("cache_read_input_tokens" in raw || "cache_creation_input_tokens" in raw) return "anthropic"
  if ("prompt_tokens" in raw || "input_tokens_details" in raw) return "openai"
  return "unknown"
}
export function normalizeUsage(value: unknown, dialect: CapabilityProfile["usage"]["dialect"] = "unknown", fallbackOutput = 0): NormalizedUsage {
  const outer = record(value)
  if (Array.isArray(outer.iterations) && outer.iterations.length) {
    const rawIterations = outer.iterations.map(record)
    const iterations = rawIterations.map(raw => normalizeUsage(raw.usage ?? raw, 'anthropic'))
    const sum = iterations.reduce((sum, usage) => ({ ...sum, inputTokens: sum.inputTokens + usage.inputTokens, outputTokens: sum.outputTokens + usage.outputTokens, uncachedInputTokens: sum.uncachedInputTokens + usage.uncachedInputTokens, cacheReadInputTokens: sum.cacheReadInputTokens + usage.cacheReadInputTokens, cacheCreationInputTokens: sum.cacheCreationInputTokens + usage.cacheCreationInputTokens, observedCacheFields: sum.observedCacheFields || usage.observedCacheFields, cacheCreation5mInputTokens: (sum.cacheCreation5mInputTokens ?? 0) + (usage.cacheCreation5mInputTokens ?? 0), cacheCreation1hInputTokens: (sum.cacheCreation1hInputTokens ?? 0) + (usage.cacheCreation1hInputTokens ?? 0), cacheCreation30mInputTokens: (sum.cacheCreation30mInputTokens ?? 0) + (usage.cacheCreation30mInputTokens ?? 0), cacheCreation12hInputTokens: (sum.cacheCreation12hInputTokens ?? 0) + (usage.cacheCreation12hInputTokens ?? 0), reasoningTokens: (sum.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0) }), normalizeUsage({}, 'anthropic'))
    const lastMessage = rawIterations.findLastIndex(raw => raw.type === 'message')
    const compactionIterations = rawIterations.filter(raw => raw.type === 'compaction').length
    const compactionOnly = lastMessage < 0 && compactionIterations > 0
    // Нет итерации message: ответа модели не было, вход итерации compaction (контекст ДО сжатия) размером контекста не считаем.
    const contextInputTokens = lastMessage >= 0 ? iterations[lastMessage].inputTokens : compactionOnly ? undefined : iterations[iterations.length - 1].inputTokens
    return { ...sum, contextInputTokens, compactionIterations, ...(compactionOnly ? { compactionOnly } : {}) }
  }
  const raw = outer.usageMetadata && typeof outer.usageMetadata === "object" ? record(outer.usageMetadata) : outer
  if (dialect === "unknown") dialect = detectUsageDialect(raw)
  const details = record(raw.prompt_tokens_details ?? raw.input_tokens_details)
  const creation = record(raw.cache_creation)
  const observedCacheFields = [raw.cache_read_input_tokens, raw.cache_creation_input_tokens, details.cached_tokens, details.cache_write_tokens, raw.prompt_cache_hit_tokens, raw.prompt_cache_miss_tokens, raw.cachedContentTokenCount, raw.cacheReadInputTokens, raw.cacheCreationInputTokens].some(v => typeof v === "number" && Number.isFinite(v) && v >= 0)
  const read = count(raw.cacheReadInputTokens ?? raw.cache_read_input_tokens ?? raw.prompt_cache_hit_tokens ?? details.cached_tokens ?? raw.cachedContentTokenCount)
  const created5m = count(raw.cacheCreation5mInputTokens ?? creation.ephemeral_5m_input_tokens), created1h = count(raw.cacheCreation1hInputTokens ?? creation.ephemeral_1h_input_tokens)
  const writeDetails = record(details.cache_write_tokens_details)
  const created30m = count(raw.cacheCreation30mInputTokens ?? writeDetails.ttl_30m_tokens), created12h = count(raw.cacheCreation12hInputTokens ?? writeDetails.ttl_12h_tokens)
  const created = count(raw.cacheCreationInputTokens ?? raw.cache_creation_input_tokens ?? details.cache_write_tokens ?? (created5m + created1h))
  const anthropic = dialect === "anthropic" || (dialect === "unknown" && "cache_read_input_tokens" in raw)
  const input = "inputTokens" in raw ? count(raw.inputTokens) : anthropic ? count(raw.input_tokens) + read + created : count(raw.prompt_tokens ?? raw.promptTokenCount ?? raw.input_tokens ?? (count(raw.prompt_cache_miss_tokens) + read))
  const output = count(raw.outputTokens ?? raw.completion_tokens ?? raw.output_tokens ?? (typeof raw.candidatesTokenCount === "number" ? raw.candidatesTokenCount + count(raw.thoughtsTokenCount) : fallbackOutput))
  return {
    inputTokens: input, uncachedInputTokens: Math.max(0, input - read - created), cacheReadInputTokens: Math.min(input, read), cacheCreationInputTokens: Math.min(Math.max(0, input - read), created), outputTokens: output,
    observedCacheFields: typeof raw.observedCacheFields === "boolean" ? raw.observedCacheFields : observedCacheFields,
    ...(["5m", "1h", "30m", "12h"].includes(String(raw.cacheTtl)) ? { cacheTtl: raw.cacheTtl as NormalizedUsage["cacheTtl"] } : {}),
    ...(created30m || created12h ? { cacheCreation30mInputTokens: created30m, cacheCreation12hInputTokens: created12h } : {}),
    ...(created5m || created1h ? { cacheCreation5mInputTokens: created5m, cacheCreation1hInputTokens: created1h } : {}),
    ...(typeof record(raw.completion_tokens_details ?? raw.output_tokens_details).reasoning_tokens === "number" || typeof raw.thoughtsTokenCount === "number" || typeof raw.reasoningTokens === "number" ? { reasoningTokens: count(raw.reasoningTokens ?? record(raw.completion_tokens_details ?? raw.output_tokens_details).reasoning_tokens ?? raw.thoughtsTokenCount) } : {}),
  }
}
