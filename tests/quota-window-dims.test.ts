import { describe, it, expect, afterEach, vi } from "vitest"
import {
  PoolRotator,
  endpointStateKey,
  dayWindowStart,
  weekWindowStart,
  type QuotaWindowConfig,
  type ResolvedEndpoint,
  type PoolSelectOptions,
} from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderKey, ProviderModel, RotationStrategy } from "../lib/mcp-hub/delegate/types"

process.env.TEST_KEY = "sk-test"

const POOL_ID = "dim-pool"
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/** Окно провайдера: СУТКИ (сброс 00:00 UTC) — специально «не совпадает» с неделей. */
const DAY_CFG: QuotaWindowConfig = { window: "day", resetHour: 0, resetDay: 1, slowdownFactor: 0 }
/** Окно провайдера: НЕДЕЛЯ (сброс пн 00:00 UTC) — специально «не совпадает» с сутками. */
const WEEK_CFG: QuotaWindowConfig = { window: "week", resetHour: 0, resetDay: 1, slowdownFactor: 0 }

function makeProvider(): LLMProvider {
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
      { id: "slow", enabled: true, contextTokens: 128_000 },
    ],
    capabilities: { maxContextTokens: 32_768, maxOutputTokens: 4_096, vision: false, toolCalling: "native" },
  } as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as LLMProvider
}

function candidatesOf(p: LLMProvider): ResolvedEndpoint[] {
  const out: ResolvedEndpoint[] = []
  for (const m of p.models as ProviderModel[]) {
    for (const k of p.keys as ProviderKey[]) {
      out.push({
        ref: { providerId: p.id, model: m.id, keyId: k.id },
        provider: p,
        model: m,
        key: k,
        stateKey: endpointStateKey(p.id, m.id, k.id),
        contextTokens: m.contextTokens ?? p.capabilities.maxContextTokens,
        maxOutputTokens: p.capabilities.maxOutputTokens,
      })
    }
  }
  return out
}

function opts(strategy: RotationStrategy): PoolSelectOptions {
  return { strategy, exploreRatio: 0.15, warmupSuccesses: 3 }
}

function rotatorWith(cfg: QuotaWindowConfig): { r: PoolRotator; p: LLMProvider } {
  const r = new PoolRotator()
  r.setQuotaConfigResolver(() => cfg)
  return { r, p: makeProvider() }
}

afterEach(() => {
  vi.useRealTimers()
})

describe("Н3: удержание считается по окну КОНКРЕТНОЙ размерности", () => {
  it("недельный 429 при суточном окне провайдера держит до сброса НЕДЕЛИ, а не суток", () => {
    // Середина недели, чтобы суточный и недельный сбросы заведомо различались.
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z")) // среда
    const { r, p } = rotatorWith(DAY_CFG)
    const now = Date.now()

    const res = r.recordFailure(p.id, "fast", "k1", "quota", "weekly token limit exceeded", null)
    expect(res.quotaDim).toBe("tokens-week")

    const snap = r.snapshot(p.id, "fast", "k1")!
    const weekReset = weekWindowStart(DAY_CFG, now) + 7 * DAY_MS
    const dayReset = dayWindowStart(DAY_CFG, now) + DAY_MS
    expect(snap.heldUntilByDim["tokens-week"]).toBe(weekReset)
    // Ключевая регрессия: раньше здесь оказывался суточный сброс — задача
    // просыпалась на 4 суток раньше и снова упиралась в тот же лимит.
    expect(snap.heldUntilByDim["tokens-week"]).toBeGreaterThan(dayReset)
  })

  it("суточный 429 при недельном окне провайдера держит до сброса СУТОК, а не недели", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const { r, p } = rotatorWith(WEEK_CFG)
    const now = Date.now()

    const res = r.recordFailure(p.id, "fast", "k1", "quota", "requests per day exceeded", null)
    expect(res.quotaDim).toBe("rpd")

    const snap = r.snapshot(p.id, "fast", "k1")!
    const dayReset = dayWindowStart(WEEK_CFG, now) + DAY_MS
    const weekReset = weekWindowStart(WEEK_CFG, now) + 7 * DAY_MS
    expect(snap.heldUntilByDim.rpd).toBe(dayReset)
    // Раньше суточный лимит ждал до конца недели — простой на несколько дней.
    expect(snap.heldUntilByDim.rpd).toBeLessThan(weekReset)
  })

  it("часовой 429 (rph) держит примерно час, а не до конца суток", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const { r, p } = rotatorWith(DAY_CFG)
    const now = Date.now()

    const res = r.recordFailure(p.id, "fast", "k1", "quota", "requests per hour exceeded", null)
    expect(res.quotaDim).toBe("rph")

    const held = r.snapshot(p.id, "fast", "k1")!.heldUntilByDim.rph!
    expect(held).toBeGreaterThanOrEqual(now + HOUR_MS)
    expect(held).toBeLessThan(now + HOUR_MS + 5 * 60_000) // час + джиттер
  })

  it("earliestAvailability для часового лимита обещает пробуждение через ~час", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const { r, p } = rotatorWith(DAY_CFG)
    const cands = candidatesOf(p)
    const now = Date.now()
    // Оба эндпоинта пула упёрлись в часовой лимит → пул целиком «ждёт час».
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per hour exceeded", null)
    r.recordFailure(p.id, "slow", "k1", "quota", "requests per hour exceeded", null)

    expect(r.select(POOL_ID, cands, opts("failover"))).toBeNull()
    const eta = r.earliestAvailability(cands, opts("failover"), now)
    expect(eta).not.toBeNull()
    expect(eta! - now).toBeGreaterThanOrEqual(HOUR_MS)
    expect(eta! - now).toBeLessThan(HOUR_MS + 5 * 60_000)
  })

  it("публичная статистика показывает сброс окна КАЖДОЙ размерности отдельно", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const { r, p } = rotatorWith(DAY_CFG)
    const now = Date.now()
    // Регистрируем реальный запрос (rpm/rph/rpd/rpw) и потребление токенов
    // (tpm/tokens-day/tokens-week) — только «живые» размерности попадают в §4.1.
    r.noteRequestStart(p.id, "fast", "k1", now)
    r.noteRequestEnd(p.id, "fast", "k1")
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 500, outputTokens: 10 })
    r.noteUsage(p.id, "fast", "k1", 100, now)

    const stats = r.publicStatsForProvider(p).find((s) => s.model === "fast" && s.keyId === "k1")!
    const byDim = new Map(stats.quota!.dims.map((d) => [d.dimension, d.resetAt]))
    expect(byDim.get("rpm")).toBeLessThanOrEqual(now + 60_000)
    expect(byDim.get("rpd")).toBe(dayWindowStart(DAY_CFG, now) + DAY_MS)
    expect(byDim.get("tokens-week")).toBe(weekWindowStart(DAY_CFG, now) + 7 * DAY_MS)
  })
})

describe("Учёт квотных попаданий (quotaHits)", () => {
  it("429 без распознанной размерности считается РОВНО один раз", () => {
    const { r, p } = rotatorWith(DAY_CFG)
    // Ни текста, ни Retry-After → dim="unknown" → консервативное удержание.
    const res = r.recordFailure(p.id, "fast", "k1", "quota", "", null)
    expect(res.quotaDim).toBe("unknown")
    expect(r.snapshot(p.id, "fast", "k1")!.quotaHits).toBe(1)
  })

  it("распознанный 429 тоже даёт ровно +1 к quotaHits", () => {
    const { r, p } = rotatorWith(DAY_CFG)
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per day exceeded", null)
    expect(r.snapshot(p.id, "fast", "k1")!.quotaHits).toBe(1)
  })
})
