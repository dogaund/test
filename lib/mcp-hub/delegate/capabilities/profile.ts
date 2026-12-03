import type { LLMProvider } from "../types"
import { knownProfile } from "./known-profiles"
import { learnedPatch } from "./learned-store"
import { modelsDevProfile } from "./models-dev"
import type { CapabilityPatch, CapabilityProfile, CapabilitySource } from "./types"
export type { CapabilityProfile } from "./types"
export function resolveCapabilityLayers(layers: Array<{ source: CapabilitySource; profile: CapabilityPatch }>, protocol = "openai"): CapabilityProfile {
  const result: CapabilityProfile = { promptCache: { mode: "unknown" }, reasoning: { request: "unknown", roundTrip: "unknown", roundTripRequiredWithTools: "unknown", roundTripForbidden: "unknown" }, usage: { dialect: protocol === "anthropic" ? "anthropic" : "openai" }, source: {} }
  for (const section of ["promptCache", "reasoning", "usage"] as const) for (const key of Object.keys(result[section])) result.source[`${section}.${key}`] = "default"
  for (const layer of [...layers].reverse()) {
    for (const section of ["promptCache", "reasoning", "usage"] as const) {
      for (const [key, value] of Object.entries(layer.profile[section] ?? {})) {
        if (value === undefined) continue
        ;(result[section] as Record<string, unknown>)[key] = structuredClone(value)
        result.source[`${section}.${key}`] = layer.source
      }
    }
  }
  return result
}
export function capabilityProfile(provider: LLMProvider): CapabilityProfile {
  const override: CapabilityPatch = structuredClone(provider.capabilityOverrides ?? {})
  if (provider.promptCaching === false) override.promptCache = { ...override.promptCache, mode: "none" }
  else if (provider.promptCaching === "5m" || provider.promptCaching === "1h") override.promptCache = { ...override.promptCache, mode: "explicit", ttlOptions: [provider.promptCaching] }
  if (provider.reasoningRoundTrip) override.reasoning = { ...override.reasoning, roundTrip: provider.reasoningRoundTrip }
  return resolveCapabilityLayers([
    { source: "override", profile: override }, { source: "learned", profile: learnedPatch(provider) },
    { source: "models.dev", profile: modelsDevProfile(provider) }, { source: "known", profile: knownProfile(provider) },
  ], provider.protocol)
}
