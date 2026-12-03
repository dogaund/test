import type { LLMProvider } from "../types"
import type { CapabilityPatch } from "./types"
import { paidOpenAICache } from "./model-policy"
import registryOverrides from "../models-registry-overrides.json"
import { sanitizeCapabilityOverrides } from "./configuration"
/** Минимальная длина кэшируемого префикса Anthropic зависит от модели (prompt-caching docs). */
export function anthropicMinCacheTokens(model: string): number {
  const id = model.toLowerCase().replace(/^anthropic\//, "")
  if (/(opus-4[-.][56]|haiku-4[-.]5)/.test(id)) return 4096
  if (/(opus-4[-.]7|mythos-preview)/.test(id)) return 2048
  if (/(fable-5|mythos-5|opus-5|sonnet-5[-.]5|haiku-5[-.]5)/.test(id)) return 512
  return 1024
}
export interface KnownProfileRule { host?: string; protocol?: string; modelPrefix?: string; profile: CapabilityPatch }
/** Форма правила из JSON: объект с host или protocol (профиль санируется отдельно). */
function isKnownProfileRuleShape(rule: unknown): rule is KnownProfileRule {
  if (!rule || typeof rule !== "object") return false
  const { host, protocol } = rule as { host?: unknown; protocol?: unknown }
  return typeof host === "string" || typeof protocol === "string"
}
const KNOWN_PROFILES: KnownProfileRule[] = [
  { protocol: "anthropic", profile: { promptCache: { mode: "explicit", minPrefixTokens: 1024, ttlOptions: ["5m", "1h"], readMultiplier: 0.1, writeMultiplier: { "5m": 1.25, "1h": 2 } }, reasoning: { request: "anthropic-thinking", roundTrip: "anthropic-thinking", roundTripRequiredWithTools: true, roundTripForbidden: false, minBudgetTokens: 1024 }, usage: { dialect: "anthropic" } } },
  { host: "api.openai.com", profile: { promptCache: { mode: "automatic", minPrefixTokens: 1024, readMultiplier: 0.5, cacheKeyParam: "prompt_cache_key" }, reasoning: { request: "openai-effort", roundTrip: "none", roundTripRequiredWithTools: false, roundTripForbidden: true }, usage: { dialect: "openai" } } },
  { host: "api.deepseek.com", profile: { promptCache: { mode: "automatic" }, reasoning: { request: "chat-template-kwargs", roundTrip: "reasoning-content", roundTripRequiredWithTools: true, roundTripForbidden: false }, usage: { dialect: "deepseek" } } },
  { host: "generativelanguage.googleapis.com", profile: { promptCache: { mode: "automatic" }, reasoning: { request: "openai-effort", roundTrip: "gemini-thought-signature", roundTripRequiredWithTools: true, roundTripForbidden: false }, usage: { dialect: "gemini" } } },
  { host: "openrouter.ai", profile: { promptCache: { mode: "automatic" }, reasoning: { request: "openrouter-reasoning", roundTrip: "openrouter-reasoning-details", roundTripRequiredWithTools: false, roundTripForbidden: false }, usage: { dialect: "openai" } } },
  { host: "openrouter.ai", modelPrefix: "anthropic/", profile: { promptCache: { mode: "explicit", ttlOptions: ["5m", "1h"], minPrefixTokens: 1024, readMultiplier: 0.1, writeMultiplier: { "5m": 1.25, "1h": 2 } } } },
  { host: "openrouter.ai", modelPrefix: "google/", profile: { promptCache: { mode: "explicit", ttlOptions: ["5m"] } } },
]
export function knownProfile(provider: LLMProvider): CapabilityPatch {
  const host = new URL(provider.baseUrl).hostname
  const result: CapabilityPatch = {}
  // JSON оверрайдов — внешний вход: правила проверяются защитником, а не приведением.
  const configured: unknown = Reflect.get(registryOverrides, "_capabilityProfiles")
  const extra = Array.isArray(configured) ? configured.filter(isKnownProfileRuleShape).map(rule => ({ ...rule, profile: sanitizeCapabilityOverrides(rule.profile) ?? {} })) : []
  for (const rule of [...KNOWN_PROFILES, ...extra]) {
    if (rule.host && host !== rule.host || rule.protocol && provider.protocol !== rule.protocol || rule.modelPrefix && !provider.model.startsWith(rule.modelPrefix)) continue
    result.promptCache = { ...result.promptCache, ...rule.profile.promptCache }
    result.reasoning = { ...result.reasoning, ...rule.profile.reasoning }
    result.usage = { ...result.usage, ...rule.profile.usage }
  }
  // ARCH7 §3.3 (этап 7.6): ключ кэша для OpenAI-совместимых эндпоинтов, где
  // prompt_cache_key документирован (Azure OpenAI). Прочим шлюзам ключ
  // включается capabilityOverrides.promptCache.cacheKeyParam — неизвестный
  // параметр незнакомому шлюзу хаб не отправляет.
  if (provider.protocol === "openai" && /\.openai\.azure\.com$/i.test(host)) result.promptCache = { ...result.promptCache, cacheKeyParam: "prompt_cache_key" }
  if (provider.accountAuth === "chatgpt") {
    result.promptCache = { ...result.promptCache, mode: "automatic", cacheKeyParam: "prompt_cache_key" }
    result.reasoning = { request: "openai-effort", roundTrip: "openai-encrypted-reasoning", roundTripRequiredWithTools: true, roundTripForbidden: false }
  }
  if (paidOpenAICache(provider)) result.promptCache = { ...result.promptCache, readMultiplier: /^gpt-6\.1-(sol|terra)(-|$)/i.test(provider.model) ? 0.05 : 0.1, writeMultiplier: { "30m": 1.25, "12h": 2.5 } }
  if (/claude-(opus|sonnet)-5[-.]5/i.test(provider.model)) result.promptCache = { ...result.promptCache, readMultiplier: 0.05 }
  if (/claude-(fable|mythos)-5[-.]1/i.test(provider.model)) result.promptCache = { ...result.promptCache, readMultiplier: 0.025 }
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") result.promptCache = { mode: "automatic" }
  if (result.promptCache?.mode === "explicit" && (provider.protocol === "anthropic" || /(?:^|\/)anthropic\//.test(provider.model))) {
    const min = anthropicMinCacheTokens(provider.model)
    result.promptCache.minPrefixTokens = min === 1024 && provider.model.toLowerCase().includes("haiku") ? 2048 : min
  }
  return result
}
