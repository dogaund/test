import { describe, it, expect, afterEach, vi } from "vitest"
import { PoolRotator, endpointStateKey, type ResolvedEndpoint } from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderModel, ProviderKey, QuotaDimension } from "../lib/mcp-hub/delegate/types"

process.env.TEST_KEY = "sk-test"
const NOON = new Date("2026-02-04T12:00:00Z").getTime()

afterEach(() => {
  vi.useRealTimers()
})

/** N завершённых запросов на паре модель×ключ: dayRequests += N. */
function drive(r: PoolRotator, pid: string, model: string, keyId: string, n: number): void {
  for (let i = 0; i < n; i++) {
    r.noteRequestStart(pid, model, keyId, NOON)
    r.noteRequestEnd(pid, model, keyId)
  }
}

/** Размерности профиля с указанным источником. */
function dimsWithSource(r: PoolRotator, pid: string, model: string, src: string): QuotaDimension[] {
  const snap = r.profileSnapshot(pid, model)
  if (!snap) return []
  return (Object.keys(snap.limits) as QuotaDimension[]).filter((d) => snap.limits[d]?.source === src)
}

/** Кандидат для seedDeclaredFor — засев ручного провайдерского лимита. */
function candidate(p: LLMProvider, model: string, keyId: string): ResolvedEndpoint {
  const m = (p.models as ProviderModel[]).find((x) => x.id === model)!
  const k = (p.keys as ProviderKey[]).find((x) => x.id === keyId)!
  return {
    ref: { providerId: p.id, model, keyId },
    provider: p,
    model: m,
    key: k,
    stateKey: endpointStateKey(p.id, model, keyId),
    contextTokens: m.contextTokens ?? 128_000,
    maxOutputTokens: 4_096,
  } as ResolvedEndpoint
}

function makeProvider(overrides?: Partial<LLMProvider>): LLMProvider {
  return {
    id: "p",
    label: "P",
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

describe("Д73: атрибуция 429 — своя модель или общий пул провайдера", () => {
  it("низкая доля модели БЕЗ ручного провайдерского лимита → учим свой лимит (per-model, случай groq)", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    // Пул ключа выжгла в основном «fast» (20), «slow» сделала лишь 2.
    drive(r, "p", "fast", "k1", 20)
    drive(r, "p", "slow", "k1", 2)
    // 429 на «slow». Ручного провайдерского лимита НЕТ → у провайдера нет общего
    // пула на ключ (groq: квоты чисто per-model), поэтому 429 относится к её лимиту.
    r.recordFailure("p", "slow", "k1", "quota", "requests per day limit reached")

    // Модель выучила собственный лимит; account-wide атрибуции без ручного лимита нет.
    expect(dimsWithSource(r, "p", "slow", "429").length).toBeGreaterThan(0)
    const hinted = r.snapshot("p", "slow", "k1")!.dims.filter((d) => typeof d.accountWideHint === "number")
    expect(hinted).toHaveLength(0)
  })

  it("модель — единственный/основной потребитель → учим её собственный лимит (429)", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    drive(r, "p", "solo", "k1", 5)
    r.recordFailure("p", "solo", "k1", "quota", "requests per day limit reached")
    // Своя доля = 100% → это её лимит, обучение уместно.
    expect(dimsWithSource(r, "p", "solo", "429").length).toBeGreaterThan(0)
    const hinted = r.snapshot("p", "solo", "k1")!.dims.filter((d) => typeof d.accountWideHint === "number")
    expect(hinted).toHaveLength(0)
  })

  it("суммарный расход у ручного провайдерского потолка → 429 общий, модель не пессимизируем", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    const p = makeProvider({ limits: { declaredLimits: { rpd: 10 } } } as Partial<LLMProvider>)
    // Засеваем ручной провайдерский лимит (как при select).
    r.seedDeclaredFor(candidate(p, "slow", "k1"), NOON)
    r.seedDeclaredFor(candidate(p, "fast", "k1"), NOON)
    // Высокая доля «slow» (8/9), но суммарно 9 ≥ 10·0.9 — потолок общий, не её.
    drive(r, "p", "slow", "k1", 8)
    drive(r, "p", "fast", "k1", 1)
    r.recordFailure("p", "slow", "k1", "quota", "requests per day limit reached")

    expect(dimsWithSource(r, "p", "slow", "429")).toHaveLength(0)
    const hinted = r.snapshot("p", "slow", "k1")!.dims.filter((d) => typeof d.accountWideHint === "number")
    expect(hinted.length).toBeGreaterThan(0)
  })
})

describe("Д73: bySource — все известные значения и селективный сброс по источнику", () => {
  it("накапливает значения разных источников на одной размерности и чистит их выборочно", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    // 1) эмпирический 429.
    drive(r, "p", "m", "k1", 5)
    r.recordFailure("p", "m", "k1", "quota", "requests per day limit reached")
    const dim = dimsWithSource(r, "p", "m", "429")[0]
    expect(dim).toBeTruthy()
    // 2) авторитетный заголовок на ТОЙ ЖЕ размерности — победитель становится headers,
    //    но значение 429 сохраняется в bySource.
    r.applyRateLimitHeaders("p", "m", "k1", { [dim]: { limit: 1234 } }, NOON)
    let lim = r.profileSnapshot("p", "m")!.limits[dim]!
    expect(lim.source).toBe("headers")
    expect(lim.bySource?.headers?.limit).toBe(1234)
    expect(lim.bySource?.["429"]).toBeTruthy()

    // 3) сброс только заголовков → победитель откатывается к 429.
    r.resetLimitsBySource("p", ["headers"])
    lim = r.profileSnapshot("p", "m")!.limits[dim]!
    expect(lim.source).toBe("429")
    expect(lim.bySource?.headers).toBeUndefined()
    expect(lim.bySource?.["429"]).toBeTruthy()

    // 4) сброс 429 → размерность исчезает (других источников нет).
    r.resetLimitsBySource("p", ["429"])
    expect(r.profileSnapshot("p", "m")!.limits[dim]).toBeUndefined()
  })

  it("сброс по источнику ограничен своим провайдером", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    drive(r, "p1", "m", "k1", 5)
    r.recordFailure("p1", "m", "k1", "quota", "requests per day limit reached")
    drive(r, "p2", "m", "k1", 5)
    r.recordFailure("p2", "m", "k1", "quota", "requests per day limit reached")
    const p2dim = dimsWithSource(r, "p2", "m", "429")[0]

    r.resetLimitsBySource("p1", ["429"])
    // p2 не тронут.
    expect(r.profileSnapshot("p2", "m")!.limits[p2dim]?.source).toBe("429")
  })
})
