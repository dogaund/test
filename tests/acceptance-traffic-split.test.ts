/**
 * Критерий приёмки 4 (ТЗ, раздел 3) — распределение трафика, замеренное на живом
 * PoolRotator большой выборкой, а не проверкой отдельных вызовов:
 *
 *   а) топ из 1 эндпоинта  → explore ≥ 25% трафика;
 *   б) топ из 4 равных     → трафик делится между всеми, лидер < 40%.
 *
 * Почему это отдельный тест: остальные тесты explore проверяют МЕХАНИКУ (что
 * взвешивание вообще есть, что stale вплетён в долю) на единичных выборах с
 * подменённым Math.random. Ни один не измеряет ИТОГОВУЮ долю, а именно доля —
 * то, что обещано в приёмке: адаптивная формула Н5 могла бы «сойтись» к 15%
 * базового exploreRatio и все механические тесты продолжали бы проходить.
 *
 * Детерминизм: Math.random подменяется на mulberry32 с фиксированным seed,
 * поэтому доли воспроизводимы и тест не может мигать в CI.
 */
import { describe, it, expect, afterEach } from "vitest"
import { PoolRotator, endpointStateKey, type PoolSelectOptions, type ResolvedEndpoint } from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderKey, ProviderModel } from "../lib/mcp-hub/delegate/types"

/** Детерминированный PRNG (mulberry32) — стабильные доли при фиксированном seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function ep(providerId: string): ResolvedEndpoint {
  return {
    ref: { providerId, model: "m", keyId: "k" },
    provider: { id: providerId } as LLMProvider,
    model: { id: "m", enabled: true } as ProviderModel,
    key: { id: "k", enabled: true, apiKeyEnv: "" } as ProviderKey,
    stateKey: endpointStateKey(providerId, "m", "k"),
    contextTokens: 200_000,
    maxOutputTokens: 1_000,
  }
}

const SELECT_OPTS: PoolSelectOptions = {
  strategy: "adaptive-speed",
  exploreRatio: 0.15,
  warmupSuccesses: 3,
  sticky: false,
} as PoolSelectOptions

const N = 20_000

/**
 * Прогоняет N выборов и возвращает доли трафика по эндпоинтам.
 * `tpsOf(i)` задаёт скорость i-го эндпоинта (через outputTokens при фиксированном
 * genMs), чем и строится либо «один лидер», либо «четыре равных».
 */
function trafficShares(count: number, tpsOf: (i: number) => number): number[] {
  const r = new PoolRotator()
  const list = Array.from({ length: count }, (_, i) => ep(`p${i}`))
  // Калибровка: заполняем warmup, иначе выбор пойдёт по ветке calibration.
  for (let i = 0; i < count; i++) {
    for (let w = 0; w < 3; w++) {
      r.recordSuccess(`p${i}`, "m", "k", { latencyMs: 200, genMs: 1_000, outputTokens: tpsOf(i) })
    }
  }
  const hits = new Array(count).fill(0)
  for (let t = 0; t < N; t++) {
    const pick = r.select("pool", list, SELECT_OPTS)
    expect(pick).not.toBeNull()
    hits[list.findIndex((c) => c.stateKey === pick!.stateKey)]++
  }
  return hits.map((h) => h / N)
}

describe("Критерий приёмки 4: распределение трафика (ТЗ раздел 3)", () => {
  const realRandom = Math.random
  afterEach(() => {
    Math.random = realRandom
  })

  it("топ из 1 эндпоинта → explore ≥ 25% трафика", () => {
    Math.random = mulberry32(12345)
    // Лидер вчетверо быстрее остальных: топ-группа (score ≥ margin от лидера) = 1.
    const shares = trafficShares(6, (i) => (i === 0 ? 4000 : 500))
    const explore = 1 - shares[0]
    expect(explore).toBeGreaterThanOrEqual(0.25)
    // Взвешенность explore: каждый не-лидер должен получать хоть что-то.
    for (let i = 1; i < shares.length; i++) expect(shares[i]).toBeGreaterThan(0)
  })

  it("топ из 4 равных → трафик делится между всеми, лидер < 40%", () => {
    Math.random = mulberry32(67890)
    const shares = trafficShares(4, () => 1000)
    expect(Math.max(...shares)).toBeLessThan(0.4)
    // «Делится между всеми» — ни один из четырёх не выпадает из ротации.
    expect(Math.min(...shares)).toBeGreaterThan(0.05)
  })
})
