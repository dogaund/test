export type { ReasoningState, ThinkingBlock } from "../../protocol"

export type CapabilitySource = "override" | "learned" | "models.dev" | "known" | "default"
export type CacheTtl = "5m" | "1h" | "30m" | "12h"
export interface CapabilityProfile {
  promptCache: {
    mode: "explicit" | "automatic" | "none" | "unknown"
    minPrefixTokens?: number
    ttlOptions?: CacheTtl[]
    readMultiplier?: number
    writeMultiplier?: Partial<Record<CacheTtl, number>>
    cacheKeyParam?: string
    retention?: "in_memory" | "24h"
    responsesMode?: "implicit" | "explicit"
    responsesTtl?: "30m" | "12h"
  }
  reasoning: {
    request: "none" | "anthropic-thinking" | "anthropic-effort" | "openai-effort" | "openrouter-reasoning" | "chat-template-kwargs" | "unknown"
    roundTrip: "none" | "anthropic-thinking" | "reasoning-content" | "openrouter-reasoning-details" | "gemini-thought-signature" | "openai-encrypted-reasoning" | "unknown"
    roundTripRequiredWithTools: boolean | "unknown"
    roundTripForbidden: boolean | "unknown"
    minBudgetTokens?: number
  }
  usage: { dialect: "anthropic" | "openai" | "deepseek" | "gemini" | "unknown" }
  source: Record<string, CapabilitySource>
}
export type CapabilityPatch = {
  promptCache?: Partial<CapabilityProfile["promptCache"]>
  reasoning?: Partial<CapabilityProfile["reasoning"]>
  usage?: Partial<CapabilityProfile["usage"]>
}
export interface NormalizedUsage {
  inputTokens: number
  /** Вход ПОСЛЕДНЕЙ итерации type:"message" = реальный размер контекста. Нет поля → равен inputTokens. */
  contextInputTokens?: number
  /** Сколько итераций compaction было внутри ответа (Anthropic threshold). */
  compactionIterations?: number
  /** Ответ содержит только итерацию compaction (on-demand): модель не отвечала, размер контекста неизвестен. */
  compactionOnly?: boolean
  uncachedInputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  cacheTtl?: CacheTtl
  cacheCreation5mInputTokens?: number
  cacheCreation1hInputTokens?: number
  cacheCreation30mInputTokens?: number
  cacheCreation12hInputTokens?: number
  outputTokens: number
  reasoningTokens?: number
  observedCacheFields: boolean
}
export interface CacheProbeState {
  support: "unknown" | "supported" | "unsupported" | "ignored"
  checkedAt: number
  window: Array<{ prefixTokens: number; read: number; created: number; at: number; saved: number; overpaid: number }>
  disabledUntil?: number
  dayStartedAt?: number
  saved24h?: number
  overpaid24h?: number
}
