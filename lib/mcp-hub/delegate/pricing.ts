import type { LLMProvider, ProviderPricing } from "./types"
import type { CacheTtl, NormalizedUsage } from "./capabilities/types"
import { capabilityProfile } from "./capabilities/profile"
import { registryModel } from "./capabilities/models-dev"
import { getRegistrySnapshotInfo } from "./models-registry"
import { normalizeUsage } from "./capabilities/usage-normalizer"
import { paidOpenAICache } from "./capabilities/model-policy"
export function inputCost(usage: NormalizedUsage, pricing: ProviderPricing, ttl: CacheTtl | undefined = usage.cacheTtl): number {
  const base = pricing.inputPer1M
  const readRate = pricing.cacheReadPer1M ?? base * (pricing.cacheReadMultiplier ?? 1)
  const writeRate = pricing.cacheWritePer1M ?? base * (ttl==="12h" ? 2.5 : ttl==="30m" ? 1.25 : pricing.cacheWriteMultiplier ?? 1)
  let writeCost = usage.cacheCreationInputTokens * writeRate
  if (pricing.cacheWritePer1M === undefined && pricing.cacheWriteMultiplier !== undefined) {
    writeCost = usage.cacheCreationInputTokens * base * (ttl === "1h" ? 2 : pricing.cacheWriteMultiplier)
    if (usage.cacheCreation5mInputTokens !== undefined || usage.cacheCreation1hInputTokens !== undefined) {
      const five = usage.cacheCreation5mInputTokens ?? 0, hour = usage.cacheCreation1hInputTokens ?? 0
      writeCost = five * base * 1.25 + hour * base * 2 + Math.max(0, usage.cacheCreationInputTokens - five - hour) * writeRate
    }
  }
  if (pricing.cacheWritePer1M === undefined && (usage.cacheCreation30mInputTokens !== undefined || usage.cacheCreation12hInputTokens !== undefined)) {
    const short = usage.cacheCreation30mInputTokens ?? 0, long = usage.cacheCreation12hInputTokens ?? 0
    writeCost = short * base * 1.25 + long * base * 2.5 + Math.max(0, usage.cacheCreationInputTokens - short - long) * writeRate
  }
  return (usage.uncachedInputTokens * base + usage.cacheReadInputTokens * readRate + writeCost) / 1e6
}
export function resolvedPricing(provider: LLMProvider): ProviderPricing {
  const profile = capabilityProfile(provider), catalogue = registryModel(provider)?.pricing
  const model = provider.models.find(m => m.id === provider.model)
  const manual = model?.pricing && model.pricing.source !== "models.dev" ? model.pricing : provider.pricing.source !== "models.dev" && (provider.pricing.source === "manual" || provider.pricing.inputPer1M > 0 || provider.pricing.outputPer1M > 0) ? provider.pricing : undefined
  const base: ProviderPricing = manual ?? catalogue ?? model?.pricing ?? provider.pricing
  return { ...base,
    cacheReadMultiplier: profile.promptCache.readMultiplier ?? (provider.protocol === "anthropic" ? 0.1 : 0.5),
    ...(paidOpenAICache(provider) ? { cacheWriteMultiplier: profile.promptCache.writeMultiplier?.[profile.promptCache.responsesTtl ?? "30m"] ?? 1.25 }
      : profile.promptCache.mode === "explicit" ? { cacheWriteMultiplier: profile.promptCache.writeMultiplier?.[provider.promptCaching === "1h" ? "1h" : "5m"] ?? 1.25 } : {}),
    source: manual ? "manual" : catalogue ? "models.dev" : base.source,
    updatedAt: catalogue && !manual ? getRegistrySnapshotInfo().updatedAt : base.updatedAt,
  }
}
/** ТЗ-АРХ-4-АУДИТ (P1-01): взвешенный платный вход в ЭКВИВАЛЕНТНЫХ базовых
 * входных токенах — стоимость ввода по РЕАЛЬНОМУ тарифу провайдера (кэш
 * чтения/записи по фактическим TTL-бакетам 5м/1ч/30м/12ч — см. inputCost),
 * пересчитанная в единицы базовой цены входа. ЕДИНЫЙ нормализатор вместо
 * жёстких коэффициентов 0,1/1,25/2 (это тарифы Anthropic, применявшиеся
 * ранее ко всем провайдерам — на OpenAI-совместимых счёт занижался, порог
 * бюджета не срабатывал; воспроизведение аудита: 10 150 вместо 15 150).
 * undefined = достоверного тарифа нет (тестовый двойник без паспорта) —
 * вызывающий обязан пометить метрику incomplete, а не подставлять ноль. */
export function equivalentInputTokens(usage: {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  uncachedInputTokens?: number
  cacheTtl?: CacheTtl
  cacheCreation5mInputTokens?: number
  cacheCreation1hInputTokens?: number
  cacheCreation30mInputTokens?: number
  cacheCreation12hInputTokens?: number
}, provider: LLMProvider): number | undefined {
  if (provider.freeTokens) return Number.isFinite(usage.inputTokens) ? usage.inputTokens : undefined
  if (!provider.pricing || !provider.baseUrl || !provider.capabilities) return undefined
  try {
    const pricing = resolvedPricing(provider)
    if (!pricing.inputPer1M || pricing.inputPer1M <= 0) return undefined
    const cost = inputCost(normalizeUsage(usage), pricing)
    return (cost * 1e6) / pricing.inputPer1M
  } catch {
    return undefined
  }
}

export function completionCost(usage: Parameters<typeof normalizeUsage>[0], provider: LLMProvider): number {
  if (provider.freeTokens || !provider.pricing || !provider.baseUrl || !provider.capabilities) return 0
  const normalized = normalizeUsage(usage), pricing = resolvedPricing(provider)
  return inputCost(normalized, pricing) + normalized.outputTokens * pricing.outputPer1M / 1e6
}
export function cacheSavings(usage: NormalizedUsage, pricing: ProviderPricing): number {
  return usage.inputTokens * pricing.inputPer1M / 1e6 - inputCost(usage, pricing)
}
