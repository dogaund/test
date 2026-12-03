import { describe, it, expect } from "vitest"
import { PoolRotator, endpointStateKey, type ResolvedEndpoint, type PoolSelectOptions } from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderModel, ProviderKey, RotationStrategy } from "../lib/mcp-hub/delegate/types"

// keyEntryPresent считывает process.env[key.env]; выставляем перед тестами.
process.env.TEST_KEY = "sk-test"

const POOL_ID = "test-pool"

/** Минимальный провайдер с двумя моделями (fast/slow) и одним ключом. */
function makeProvider(overrides?: Partial<LLMProvider>): LLMProvider {
  return {
    id: "test",
    label: "Test",
    protocol: "openai",
    baseUrl: "http://localhost:9999/v1",
    rotation: "adaptive-speed",
    freeTokens: true,
    keys: [{ id: "k1", env: "TEST_KEY", enabled: true }],
    models: [
      { id: "fast", enabled: true, contextTokens: 128_000 },
      { id: "slow", enabled: true, contextTokens: 8_000 },
    ],
    capabilities: {
      maxContextTokens: 32_768,
      maxOutputTokens: 4_096,
      vision: false,
      toolCalling: "native",
    },
    ...overrides,
  } as LLMProvider
}

/** Разворачивает провайдера в кандидаты-эндпоинты (как service.resolveEndpoints). */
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

/** Опции выбора с заданной стратегией и дефолтами adaptive-speed. */
function opts(strategy: RotationStrategy, extra?: Partial<PoolSelectOptions>): PoolSelectOptions {
  return { strategy, exploreRatio: 0.15, warmupSuccesses: 3, ...extra }
}

describe("PoolRotator — скорость и калибровка", () => {
  it("adaptive-speed: сначала равномерно калибрует все эндпоинты (warm-up)", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    const cands = candidatesOf(p)
    const seen = new Set<string>()
    for (let i = 0; i < 6; i++) {
      const pick = r.select(POOL_ID, cands, opts("adaptive-speed"))
      expect(pick).not.toBeNull()
      seen.add(pick!.model.id)
      // Симулируем успех, чтобы warm-up продвигался.
      r.recordSuccess(p.id, pick!.model.id, pick!.key.id, { latencyMs: 100, genMs: 1000, outputTokens: 50 })
    }
    expect(seen.has("fast")).toBe(true)
    expect(seen.has("slow")).toBe(true)
  })

  it("adaptive-speed: после калибровки трафик преобладает у быстрейшего по токенам/сек", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    const cands = candidatesOf(p)
    // Калибруем: fast = 200 ток/с, slow = 20 ток/с.
    for (let i = 0; i < 3; i++) {
      r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200 })
      r.recordSuccess(p.id, "slow", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 20 })
    }
    let fastCount = 0
    for (let i = 0; i < 200; i++) {
      const pick = r.select(POOL_ID, cands, opts("adaptive-speed"))
      if (pick!.model.id === "fast") fastCount++
    }
    // При explore=15% быстрейший должен забирать заметно больше половины трафика.
    expect(fastCount).toBeGreaterThan(120)
  })

  it("fastest-tokens: выбирает эндпоинт с максимальной скоростью генерации", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    const cands = candidatesOf(p)
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 300 })
    r.recordSuccess(p.id, "slow", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 30 })
    // Обе измерены — стабильно выбираем быструю.
    expect(r.select(POOL_ID, cands, opts("fastest-tokens"))!.model.id).toBe("fast")
  })
})

describe("PoolRotator — учёт размера контекста", () => {
  it("исключает модель, в которую не влезает запрос", () => {
    const r = new PoolRotator()
    const cands = candidatesOf(makeProvider())
    // 50k токенов промпта: влезает только в fast (128k), но не в slow (8k).
    const pick = r.select(POOL_ID, cands, opts("fastest-tokens", { neededPromptTokens: 50_000 }))
    expect(pick).not.toBeNull()
    expect(pick!.model.id).toBe("fast")
  })

  it("возвращает null, если запрос не влезает ни в одну модель", () => {
    const r = new PoolRotator()
    const cands = candidatesOf(makeProvider())
    expect(r.select(POOL_ID, cands, opts("fastest-tokens", { neededPromptTokens: 500_000 }))).toBeNull()
    expect(r.hasFitting(cands, 500_000)).toBe(false)
    expect(r.hasFitting(cands, 50_000)).toBe(true)
  })
})

describe("PoolRotator — circuit breaker эндпоинта", () => {
  it("исключает эндпоинт после серии провалов", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    const cands = candidatesOf(p)
    // Роняем обе модели → нет доступных эндпоинтов.
    for (const m of ["fast", "slow"]) {
      for (let i = 0; i < 3; i++) r.recordFailure(p.id, m, "k1", "error", "boom")
    }
    expect(r.select(POOL_ID, cands, opts("failover"))).toBeNull()
  })

  it("rate-limited немедленно открывает breaker эндпоинта", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    const cands = candidatesOf(p)
    r.recordFailure(p.id, "fast", "k1", "rate-limited", "429", 60_000)
    // fast в breaker → выбираем slow.
    const pick = r.select(POOL_ID, cands, opts("failover"))
    expect(pick).not.toBeNull()
    expect(pick!.model.id).toBe("slow")
  })
})

describe("PoolRotator — sticky и единый стор", () => {
  it("sticky держит ранее выбранный эндпоинт, пока он пригоден", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    const cands = candidatesOf(p)
    const stickyTo = endpointStateKey(p.id, "slow", "k1")
    for (let i = 0; i < 5; i++) {
      const pick = r.select(POOL_ID, cands, opts("fastest-tokens", { stickyTo }))
      expect(pick!.model.id).toBe("slow")
    }
  })

  it("dropProvider стирает статистику всех эндпоинтов провайдера", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200 })
    expect(r.snapshot(p.id, "fast", "k1")).not.toBeNull()
    r.dropProvider(p.id)
    expect(r.snapshot(p.id, "fast", "k1")).toBeNull()
  })

  it("prune удаляет эндпоинты по исчезнувшим моделям/ключам", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200 })
    r.recordSuccess(p.id, "slow", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 20 })
    // Модель slow исчезла из конфига → её статистика чистится, fast остаётся.
    const trimmed = makeProvider({ models: [{ id: "fast", enabled: true, contextTokens: 128_000 }] as ProviderModel[] })
    r.prune([trimmed])
    expect(r.snapshot(p.id, "fast", "k1")).not.toBeNull()
    expect(r.snapshot(p.id, "slow", "k1")).toBeNull()
  })

  it("staleEndpoints возвращает измеренные эндпоинты старше порога", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200 })
    // Только что измерен — ещё не stale.
    expect(r.staleEndpoints(60_000)).toHaveLength(0)
    // Спустя условный час — уже stale.
    const later = Date.now() + 60 * 60_000
    const stale = r.staleEndpoints(60_000, later)
    expect(stale).toEqual([{ providerId: p.id, model: "fast", keyId: "k1" }])
  })
})
