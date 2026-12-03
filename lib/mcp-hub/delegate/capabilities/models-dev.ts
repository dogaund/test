import { lookupModel, type RegistryHit } from "../models-registry"
import type { LLMProvider } from "../types"
import type { CapabilityPatch } from "./types"
export interface ModelsDevModel {
  limit?: { context?: number; output?: number }
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number }
  reasoning?: boolean
  interleaved?: boolean | { field: string }
  tool_call?: boolean
}
export const MODELS_DEV_HOSTS: Record<string, string> = {
  "api.anthropic.com": "anthropic", "api.openai.com": "openai", "openrouter.ai": "openrouter",
  "api.deepseek.com": "deepseek", "generativelanguage.googleapis.com": "google", "api.x.ai": "xai",
  "api.groq.com": "groq", "api.mistral.ai": "mistral", "integrate.api.nvidia.com": "nvidia",
  "api.together.xyz": "togetherai", "api.fireworks.ai": "fireworks-ai", "api.cerebras.ai": "cerebras",
  "api.minimax.io": "minimax", "api.minimax.chat": "minimax-cn", "api.z.ai": "zai", "api.siliconflow.cn": "siliconflow",
  "open.bigmodel.cn": "zhipuai", "api.moonshot.ai": "moonshotai", "api.moonshot.cn": "moonshotai-cn", "api.perplexity.ai": "perplexity",
  "dashscope.aliyuncs.com": "alibaba", "dashscope-intl.aliyuncs.com": "alibaba", "api-inference.huggingface.co": "huggingface", "api.cohere.com": "cohere",
}
export function registryModel(provider: LLMProvider): RegistryHit | null {
  const mode = provider.capabilities.modelsDev ?? "auto"
  if (mode === "off") return null
  const pid = MODELS_DEV_HOSTS[new URL(provider.baseUrl).hostname]
  if (!pid && provider.accountAuth !== "chatgpt") return null
  const model = provider.model, origin = model.includes("/") ? model.split("/")[0] : ""
  const bare = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model
  const ids = [...new Set([model, bare, model.replace(/[-@]\d{4}-?\d{2}-?\d{2}$/, ""), bare.replace(/[-@]\d{4}-?\d{2}-?\d{2}$/, "")])]
  for (const providerId of [pid ?? "openai", origin].filter(Boolean)) {
    for (const id of ids) {
      const hit = lookupModel(providerId, id)
      if (hit?.source === "provider") return hit
    }
  }
  return null
}
export function modelsDevProfile(provider: LLMProvider): CapabilityPatch {
  const model = registryModel(provider)
  if (!model) return {}
  const patch: CapabilityPatch = {}
  if (model.reasoning === false) patch.reasoning = { request: "none" }
  if (typeof model.interleaved === "object" && model.interleaved.field === "reasoning_content") patch.reasoning = { ...patch.reasoning, roundTrip: "reasoning-content" }
  const base = model.pricing?.inputPer1M
  if (base && model.pricing?.cacheReadPer1M !== undefined) patch.promptCache = { readMultiplier: model.pricing.cacheReadPer1M / base }
  return patch
}
