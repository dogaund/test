import { describe, it, expect, afterEach, vi } from "vitest"
import { PoolRotator, endpointStateKey, type ResolvedEndpoint, type PoolSelectOptions } from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderModel, ProviderKey, RotationStrategy } from "../lib/mcp-hub/delegate/types"

process.env.TEST_KEY = "sk-test"

// Полдень фиксированной даты — чтобы календарные окна (rpd) не перекатывались
// посреди теста и dayRequests был детерминирован.
const NOON = new Date("2026-02-04T12:00:00Z").getTime()

function makeProvider(overrides?: Partial<LLMProvider>): LLMProvider {
  return {
    id: "test",
    label: "Test",
    protocol: "openai",
    baseUrl: "http://localhost:9999/v1",
    rotation: "adaptive-speed",
    freeTokens: true,
    keys: [{ id: "k1", apiKeyEnv: "TEST_KEY", enabled: true }],
    models: [
      { id: "fast", enabled: true, contextTokens: 128_000 },
      { id: "slow", enabled: true, contextTokens: 128_000 },
    ],
    capabilities: { maxContextTokens: 32_768, maxOutputTokens: 4_096, vision: false, toolCalling: "native" },
    ...overrides,
  } as LLMProvider
}

function candidatesOf(p: LLMProvider): ResolvedEndpoint[] {
  const out: ResolvedEndpoint[] = []
  for (const m of p.models as ProviderModel[]) {
    if (m.enabled === false) continue
    const contextTokens = m.contextTokens && m.contextTokens > 0 ? m.contextTokens : p.capabilities.maxContextTokens
    const maxOutputTokens = m.maxOutputTokens ?? p.capabilities.maxOutputTokens
    for (const k of p.keys as ProviderKey[]) {
      out.push({
        ref: { providerId: p.id, model: m.id, keyId: k.id },
        provider: p,
        model: m,
        key: k,
        stateKey: endpointStateKey(p.id, m.id, k.id),
        contextTokens,
        maxOutputTokens,
      })
    }
  }
  return out
}

function opts(strategy: RotationStrategy, extra?: Partial<PoolSelectOptions>): PoolSelectOptions {
  return { strategy, exploreRatio: 0.15, warmupSuccesses: 3, ...extra }
}

/** N завершённых запросов на паре модель×ключ: dayRequests += N, in-flight → 0. */
function drive(r: PoolRotator, providerId: string, model: string, keyId: string, n: number): void {
  for (let i = 0; i < n; i++) {
    r.noteRequestStart(providerId, model, keyId, NOON)
    r.noteRequestEnd(providerId, model, keyId)
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe("Д72: провайдерский лимит — единый на ключ, учёт account-wide (per-key)", () => {
  it("суммирует расход по ВСЕМ моделям одного ключа против провайдерского лимита", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    const p = makeProvider({ limits: { declaredLimits: { rpd: 10 } } } as Partial<LLMProvider>)
    const cands = candidatesOf(p)

    // Одна модель израсходовала 6 из 10 — сама по себе НЕ превышает лимит.
    drive(r, p.id, "fast", "k1", 6)
    expect(r.usabilityOf(cands, endpointStateKey(p.id, "fast", "k1"), opts("failover"))).toBe("ok")

    // Вторая модель того же ключа добавила ещё 6 → account = 12 > 10.
    drive(r, p.id, "slow", "k1", 6)

    // КЛЮЧЕВОЕ: fast израсходовал лишь 6 (< 10 per-model), но блокируется, потому
    // что СУММА по ключу (fast+slow = 12) перелила единый провайдерский лимит.
    expect(r.usabilityOf(cands, endpointStateKey(p.id, "fast", "k1"), opts("failover"))).toBe("quota")
    expect(r.usabilityOf(cands, endpointStateKey(p.id, "slow", "k1"), opts("failover"))).toBe("quota")
  })

  it("учёт изолирован по ключам: перерасход k1 не трогает k2", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    const p = makeProvider({
      keys: [
        { id: "k1", apiKeyEnv: "TEST_KEY", enabled: true },
        { id: "k2", apiKeyEnv: "TEST_KEY", enabled: true },
      ],
      limits: { declaredLimits: { rpd: 5 } },
    } as Partial<LLMProvider>)
    const cands = candidatesOf(p)

    // Перебираем лимит на k1 (fast+slow = 6 > 5).
    drive(r, p.id, "fast", "k1", 3)
    drive(r, p.id, "slow", "k1", 3)

    expect(r.usabilityOf(cands, endpointStateKey(p.id, "fast", "k1"), opts("failover"))).toBe("quota")
    // k2 не тронут — свой независимый счёт, эндпоинт пригоден.
    expect(r.usabilityOf(cands, endpointStateKey(p.id, "fast", "k2"), opts("failover"))).toBe("ok")
  })

  it("модельный declaredLimits остаётся PER-MODEL и не суммируется на соседнюю модель ключа", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    // Лимит объявлен на модели fast, у slow — нет; провайдерского лимита нет.
    const p = makeProvider({
      models: [
        { id: "fast", enabled: true, contextTokens: 128_000, declaredLimits: { rpd: 5 } },
        { id: "slow", enabled: true, contextTokens: 128_000 },
      ],
    } as Partial<LLMProvider>)
    const cands = candidatesOf(p)

    // fast перебрал свой модельный лимит.
    drive(r, p.id, "fast", "k1", 6)
    expect(r.usabilityOf(cands, endpointStateKey(p.id, "fast", "k1"), opts("failover"))).toBe("quota")
    // slow того же ключа НЕ наследует модельный лимит fast и не суммируется — пригоден.
    expect(r.usabilityOf(cands, endpointStateKey(p.id, "slow", "k1"), opts("failover"))).toBe("ok")
  })
})
