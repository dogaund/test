import type { CapabilityPatch } from "./types"
export const ROUND_TRIPS = ["none", "anthropic-thinking", "reasoning-content", "openrouter-reasoning-details", "gemini-thought-signature", "openai-encrypted-reasoning", "unknown"] as const
const values: Record<string, readonly unknown[]> = {
  "promptCache.mode": ["explicit", "automatic", "none", "unknown"],
  "promptCache.retention": ["in_memory", "24h"],
  "promptCache.responsesMode": ["implicit", "explicit"],
  "promptCache.responsesTtl": ["30m", "12h"],
  "reasoning.request": ["none", "anthropic-thinking", "anthropic-effort", "openai-effort", "openrouter-reasoning", "chat-template-kwargs", "unknown"],
  "reasoning.roundTrip": ROUND_TRIPS,
  "reasoning.roundTripRequiredWithTools": [true, false, "unknown"], "reasoning.roundTripForbidden": [true, false, "unknown"],
  "usage.dialect": ["anthropic", "openai", "deepseek", "gemini", "unknown"],
}
export function sanitizeCapabilityOverrides(value: unknown): CapabilityPatch | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const result: Record<string, Record<string, unknown>> = {}
  for (const section of ["promptCache", "reasoning", "usage"]) {
    const raw = (value as Record<string, unknown>)[section]
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    for (const [key, v] of Object.entries(raw)) {
      const path = `${section}.${key}`
      if (values[path]?.includes(v) || ["promptCache.minPrefixTokens", "promptCache.readMultiplier", "reasoning.minBudgetTokens"].includes(path) && typeof v === "number" && Number.isFinite(v) && v >= 0) (result[section] ??= {})[key] = v
      if (path === "promptCache.ttlOptions" && Array.isArray(v) && v.every(item => item === "5m" || item === "1h")) (result[section] ??= {})[key] = v
      if (path === "promptCache.cacheKeyParam" && v === "prompt_cache_key") (result[section] ??= {})[key] = v
      if (path === "promptCache.writeMultiplier" && v && typeof v === "object") {
        const multipliers = Object.fromEntries(Object.entries(v).filter(([ttl, n]) => ["5m", "1h", "30m", "12h"].includes(ttl) && typeof n === "number" && Number.isFinite(n) && n >= 0))
        if (Object.keys(multipliers).length) (result[section] ??= {})[key] = multipliers
      }
    }
  }
  return Object.keys(result).length ? result as CapabilityPatch : undefined
}
