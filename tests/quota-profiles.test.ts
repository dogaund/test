/**
 * TZ-quota-profiles §6 — 12 кейсов многомерных квот и профилей провайдер×модель.
 * Покрывают: классификатор размерностей (§2.1), парсер заголовков x-ratelimit-*
 * (§2.5), общее обучение / раздельное потребление ключей (P3), изоляцию профилей
 * (P2/P4), предиктивное удержание (§3.3), протухание (§3.4), миграцию легаси-полей
 * (§1.3) и паспорт дискавери (§2.6).
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { PoolRotator, endpointStateKey, classifyQuotaDimension, type ResolvedEndpoint, type PoolSelectOptions } from "../lib/mcp-hub/delegate/rotation"
import type { EndpointStateRow } from "../lib/mcp-hub/delegate/persistence"
import { parseRateLimitHeaders, discoverModels } from "../lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "../lib/mcp-hub/delegate/providers-config"
import type { LLMProvider, ProviderModel, ProviderKey, RotationStrategy } from "../lib/mcp-hub/delegate/types"

process.env.TEST_KEY = "sk-test"

const POOL_ID = "quota-profiles-pool"

/** Провайдер с произвольным набором моделей и ключей одной пары. */
function makeProvider(modelIds: string[], keyIds: string[], overrides?: Partial<LLMProvider>): LLMProvider {
  return {
    id: "prov",
    label: "Prov",
    protocol: "openai",
    baseUrl: "http://localhost:9/v1",
    rotation: "failover",
    freeTokens: true,
    keys: keyIds.map((id) => ({ id, env: "TEST_KEY", enabled: true })),
    models: modelIds.map((id) => ({ id, enabled: true, contextTokens: 128_000 })),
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

function opts(strategy: RotationStrategy = "failover", extra?: Partial<PoolSelectOptions>): PoolSelectOptions {
  return { strategy, exploreRatio: 0.15, warmupSuccesses: 3, ...extra }
}

const OK = { latencyMs: 10 }

/**
 * Один HTTP-запрос глазами ротатора (Н1): старт учитывается ТОЛЬКО в
 * noteRequestStart (как в реальном потоке worker onRequestStart / probe),
 * итог замера — в recordSuccess (который запросы больше НЕ инкрементирует).
 * Н2: потребление токенов окна (tpm + окно квоты) учитывается noteUsage по
 * факту итерации — recordSuccess токены в окна больше НЕ кладёт.
 */
function req(
  r: PoolRotator,
  providerId: string,
  model: string,
  keyId: string,
  sample: { latencyMs: number; workerTokens?: number } = OK,
): void {
  r.noteRequestStart(providerId, model, keyId)
  if (sample.workerTokens && sample.workerTokens > 0) {
    r.noteUsage(providerId, model, keyId, sample.workerTokens)
  }
  r.recordSuccess(providerId, model, keyId, sample)
  // Н9: запрос ЗАВЕРШЁН — освобождаем резерв in-flight парно к noteRequestStart
  // (как onRequestEnd в worker). Без этого счётчик in-flight «залипает» и
  // предиктивная проверка rpm/rpd навсегда исключает эндпоинт.
  r.noteRequestEnd(providerId, model, keyId)
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ===========================================================================
// 1. P1/P5 — 429 «requests per minute» учит только rpm, короткое удержание
// ===========================================================================
describe("§6.1 P1/P5: rpm выучен, токеновые размерности не тронуты", () => {
  it("429 rpm ставит удержание ≤ 63 с и после +61 с эндпоинт снова пригоден", () => {
    vi.spyOn(Math, "random").mockReturnValue(0) // джиттер удержания = 0 (детерминизм)
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["k1"])
    const cands = candidatesOf(p)
    const sk = endpointStateKey(p.id, "fast", "k1")

    // Три запроса в скользящей минуте → потребление rpm = 3.
    for (let i = 0; i < 3; i++) req(r, p.id, "fast", "k1")
    const now = Date.now()
    const outcome = r.recordFailure(p.id, "fast", "k1", "quota", "requests per minute", null)

    expect(outcome.quotaDim).toBe("rpm")
    expect(outcome.rateHeld).toBe(true) // минутное удержание = событие `rate`, не `quota`
    expect(outcome.quotaHeld).toBe(false)

    const prof = r.profileSnapshot(p.id, "fast")!
    expect(prof.limits.rpm).toMatchObject({ limit: 3, source: "429" })
    expect(prof.limits.rpm!.hits).toBe(1)
    // Токеновые размерности НЕ тронуты (P5: отсутствие ≠ ноль).
    expect(prof.limits.tpm).toBeUndefined()
    expect(prof.limits["tokens-day"]).toBeUndefined()
    expect(prof.limits["tokens-week"]).toBeUndefined()

    const snap = r.snapshot(p.id, "fast", "k1")!
    const held = snap.heldUntilByDim.rpm!
    expect(held).toBeGreaterThan(now)
    expect(held).toBeLessThanOrEqual(now + 63_000) // короткое удержание (§3.1)
    expect(r.usabilityOf(cands, sk, opts())).toBe("rate")

    // Скользящая минута прошла → эндпоинт снова пригоден.
    vi.setSystemTime(now + 61_000)
    expect(r.usabilityOf(cands, sk, opts())).toBe("ok")
  })
})

// ===========================================================================
// 2. P3 — общее обучение пары, предиктив по СОБСТВЕННЫМ счётчикам ключа
// ===========================================================================
describe("§6.2 P3: 429 на ключе A виден профилю ключа B", () => {
  it("лимит общий, но предиктивное исключение B считает счётчики B", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["A", "B"])
    const cands = candidatesOf(p)
    const skB = endpointStateKey(p.id, "fast", "B")

    // A нарабатывает 5 запросов и ловит rpm-лимит → профиль пары = 5.
    for (let i = 0; i < 5; i++) req(r, p.id, "fast", "A")
    r.recordFailure(p.id, "fast", "A", "quota", "requests per minute", null)
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm!.limit).toBe(5)

    // У B минута пуста → он пригоден, несмотря на исчерпание A (раздельное потребление).
    expect(r.usabilityOf(cands, skB, opts())).toBe("ok")

    // Наполняем счётчики B до порога предиктива (блокировка при used+1 > limit).
    for (let i = 0; i < 4; i++) req(r, p.id, "fast", "B")
    expect(r.usabilityOf(cands, skB, opts())).toBe("ok") // used=4, 4+1 = 5 ≤ 5
    req(r, p.id, "fast", "B")
    expect(r.usabilityOf(cands, skB, opts())).toBe("rate") // used=5, 5+1 > 5
  })
})

// ===========================================================================
// 3. P3 — раздельное потребление: A held → выбирается B; сумма ≈ 2×limit
// ===========================================================================
describe("§6.3 P3: A исчерпал rpm → ротатор уходит на B", () => {
  it("суммарное потребление пары за минуту ≈ 2×limit", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["A", "B"])
    const cands = candidatesOf(p)

    // A: 3 запроса + rpm-лимит=3 → A удержан.
    for (let i = 0; i < 3; i++) req(r, p.id, "fast", "A")
    r.recordFailure(p.id, "fast", "A", "quota", "requests per minute", null)
    expect(r.usabilityOf(cands, endpointStateKey(p.id, "fast", "A"), opts())).toBe("rate")

    // select обязан отдать B (единственный пригодный).
    const pick = r.select(POOL_ID, cands, opts())
    expect(pick).not.toBeNull()
    expect(pick!.ref.keyId).toBe("B")

    // B добирает свои 3 запроса → пара суммарно сделала ~2×limit.
    for (let i = 0; i < 3; i++) req(r, p.id, "fast", "B")
    const usedA = r.snapshot(p.id, "fast", "A")!.dims.find((d) => d.dimension === "rpm")!.used
    const usedB = r.snapshot(p.id, "fast", "B")!.dims.find((d) => d.dimension === "rpm")!.used
    expect(usedA).toBe(3)
    expect(usedB).toBe(3)
    expect(usedA + usedB).toBe(6) // ≈ 2 × limit(3)
  })
})

// ===========================================================================
// 4. P2/P4 — изоляция четырёх профилей
// ===========================================================================
describe("§6.4 P2/P4: 429 одной пары не трогает остальные", () => {
  it("две модели у двух провайдеров = четыре независимых профиля", () => {
    const r = new PoolRotator()
    // Пары: X/m1, X/m2, Y/m1, Y/m2.
    const X = makeProvider(["m1", "m2"], ["k1"], { id: "X" })
    const Y = makeProvider(["m1", "m2"], ["k1"], { id: "Y" })

    req(r, "X", "m1", "k1")
    req(r, "X", "m1", "k1")
    r.recordFailure("X", "m1", "k1", "quota", "requests per minute", null)

    // Обучилась ТОЛЬКО пара X/m1.
    expect(r.profileSnapshot("X", "m1")!.limits.rpm!.limit).toBe(2)
    expect(r.profileSnapshot("X", "m2")).toBeNull()
    expect(r.profileSnapshot("Y", "m1")).toBeNull()
    expect(r.profileSnapshot("Y", "m2")).toBeNull()
    // Профиль X/m1 не влияет на выбор в других парах.
    expect(r.usabilityOf(candidatesOf(X), endpointStateKey("X", "m2", "k1"), opts())).toBe("ok")
    expect(r.usabilityOf(candidatesOf(Y), endpointStateKey("Y", "m1", "k1"), opts())).toBe("ok")
  })
})

// ===========================================================================
// 5. RPM без дневной (P5) — токеновая размерность не ограничивает выбор
// ===========================================================================
describe("§6.5 P5: только rpm выучен, tokens-day не мешает", () => {
  it("огромное потребление токенов не удерживает эндпоинт без токенового лимита", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["k1"])
    const cands = candidatesOf(p)
    const sk = endpointStateKey(p.id, "fast", "k1")

    // Наработали много токенов, поймали rpm (не токеновый) лимит.
    req(r, p.id, "fast", "k1", { latencyMs: 10, workerTokens: 500_000 })
    req(r, p.id, "fast", "k1", { latencyMs: 10, workerTokens: 500_000 })
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per minute", null)

    const prof = r.profileSnapshot(p.id, "fast")!
    expect(prof.limits.rpm!.limit).toBe(2)
    expect(prof.limits["tokens-day"]).toBeUndefined() // токеновая норма не поймана

    // Минута прошла → rpm свободен; дневные токены (1M) не ограничивают (лимита нет).
    // Ждём > 60 с + макс. джиттер удержания (§3.1: до конца минуты + 1–3 с), иначе
    // heldUntilByDim.rpm ещё активен и эндпоинт числится "rate".
    vi.setSystemTime(Date.now() + 64_000)
    const snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.windowTokens).toBe(1_000_000)
    expect(r.usabilityOf(cands, sk, opts())).toBe("ok")
  })
})

// ===========================================================================
// 5а. RPS — секундное окно: аналог rpm в секундной шкале
// ===========================================================================
describe("rps: секундное скользящее окно", () => {
  it("429 «requests per second» учит rps и ставит суб-секундное удержание", () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["k1"])
    const cands = candidatesOf(p)

    // Два запроса в текущей секунде → потребление rps = 2.
    for (let i = 0; i < 2; i++) req(r, p.id, "fast", "k1")
    const outcome = r.recordFailure(p.id, "fast", "k1", "quota", "requests per second", null)

    expect(outcome.quotaDim).toBe("rps")
    expect(outcome.rateHeld).toBe(true) // короткое удержание — событие `rate`, не `quota`
    expect(outcome.quotaHeld).toBe(false)

    const prof = r.profileSnapshot(p.id, "fast")!
    expect(prof.limits.rps).toMatchObject({ limit: 2, source: "429" })
    // Минутные и токеновые оси НЕ тронуты (P5: отсутствие ≠ ноль).
    expect(prof.limits.rpm).toBeUndefined()
    expect(prof.limits.tpm).toBeUndefined()

    // Удержание секундной шкалы: эндпоинт снова пригоден максимум через ~1.3 с
    // (секунда окна + суб-секундный джиттер), а не через минуту.
    expect(r.select(POOL_ID, cands, opts())).toBeNull()
    vi.advanceTimersByTime(1_300)
    expect(r.select(POOL_ID, cands, opts())).not.toBeNull()
  })

  it("declared rps предиктивно держит эндпоинт и отпускает в пределах секунды", () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["k1"])
    ;(p.models[0] as ProviderModel).declaredLimits = { rps: 2 }
    const cands = candidatesOf(p)
    // Засев объявленных лимитов происходит в usable() при select() — прогреем.
    expect(r.select(POOL_ID, cands, opts())).not.toBeNull()

    // Исчерпание объявленного лимита: 2 запроса в одну секунду.
    req(r, p.id, "fast", "k1")
    req(r, p.id, "fast", "k1")
    expect(r.select(POOL_ID, cands, opts())).toBeNull() // предиктив: третий не пускаем
    vi.advanceTimersByTime(1_100) // окно секунды уехало
    expect(r.select(POOL_ID, cands, opts())).not.toBeNull()
  })
})

// ===========================================================================
// 6. Классификатор §2.1 — таблица случаев; unknown не обучает
// ===========================================================================
describe("§6.6 классификатор размерности (§2.1)", () => {
  it("распознаёт размерность по тексту тела", () => {
    expect(classifyQuotaDimension({ message: "requests per second limit exceeded" })).toBe("rps")
    expect(classifyQuotaDimension({ message: "Rate limit: requests per minute exceeded" })).toBe("rpm")
    expect(classifyQuotaDimension({ message: "tokens per minute limit reached" })).toBe("tpm")
    expect(classifyQuotaDimension({ message: "too many requests per day" })).toBe("rpd")
    expect(classifyQuotaDimension({ message: "daily quota exhausted" })).toBe("tokens-day")
    expect(classifyQuotaDimension({ message: "weekly limit hit" })).toBe("tokens-week")
  })

  it("падает на retry-after, если текст не распознан", () => {
    expect(classifyQuotaDimension({ retryAfterMs: 30_000 })).toBe("rpm") // короткое окно
    expect(classifyQuotaDimension({ retryAfterMs: 2 * 60 * 60_000 })).toBe("tokens-day") // длинное
    expect(classifyQuotaDimension({ retryAfterMs: 8 * 60 * 60_000 })).toBe("tokens-day") // очень длинное
  })

  it("без текста и без retry-after → unknown", () => {
    expect(classifyQuotaDimension({})).toBe("unknown")
    expect(classifyQuotaDimension({ status: 429, retryAfterMs: null })).toBe("unknown")
  })

  it("нераспознанный rate-limit (§2.3) не обучает профиль и не ставит удержание размерности", () => {
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["k1"])
    req(r, p.id, "fast", "k1")
    const outcome = r.recordFailure(p.id, "fast", "k1", "rate-limited", undefined, null)
    expect(outcome.quotaHeld).toBe(false)
    expect(r.profileSnapshot(p.id, "fast")).toBeNull() // ни одна размерность не выучена
    const snap = r.snapshot(p.id, "fast", "k1")!
    expect(Object.keys(snap.heldUntilByDim)).toHaveLength(0)
    expect(snap.quotaHeldUntil).toBe(0)
  })
})

// ===========================================================================
// 7. Предиктивное удержание §3.3
// ===========================================================================
describe("§6.7 предиктив (§3.3): следующий запрос перелил бы лимит", () => {
  it("ниже порога — пригоден и выбирается; на пороге — rate и select пропускает", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["k1"])
    const cands = candidatesOf(p)
    const sk = endpointStateKey(p.id, "fast", "k1")

    // Выучиваем rpm=10, затем очищаем минуту.
    for (let i = 0; i < 10; i++) req(r, p.id, "fast", "k1")
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per minute", null)
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm!.limit).toBe(10)
    vi.setSystemTime(Date.now() + 61_000)

    // 9 запросов: 10-й ровно укладывается в лимит (9+1 = 10, не «больше») →
    // эндпоинт пригоден. Ни один слот окна не теряется: лимит выбирается целиком.
    for (let i = 0; i < 9; i++) req(r, p.id, "fast", "k1")
    expect(r.usabilityOf(cands, sk, opts())).toBe("ok")
    expect(r.select(POOL_ID, cands, opts())).not.toBeNull()

    // 10-й запрос сделан: следующий ПЕРЕЛИЛ бы лимит (10+1 > 10) → rate,
    // select пропускает эндпоинт.
    req(r, p.id, "fast", "k1")
    expect(r.usabilityOf(cands, sk, opts())).toBe("rate")
    expect(r.select(POOL_ID, cands, opts())).toBeNull()
  })
})

// ===========================================================================
// 8. Протухание §3.4 — 429-лимит забывается, headers-лимит нет
// ===========================================================================
describe("§6.8 протухание (§3.4)", () => {
  it("превышение лимита без 429 в ≥3 окнах сбрасывает 429-лимит; headers-лимит остаётся", () => {
    vi.useFakeTimers()
    const t0 = new Date("2026-01-01T12:00:00Z").getTime()
    vi.setSystemTime(t0)
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["k1"])

    // rpm=2 выучен по 429.
    req(r, p.id, "fast", "k1")
    req(r, p.id, "fast", "k1")
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per minute", null)
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm!.limit).toBe(2)

    // Ещё 3 успешных запроса при потреблении ≥ лимита без 429 → 3 «промаха».
    for (let i = 0; i < 3; i++) req(r, p.id, "fast", "k1")

    // За 14 суток ни одного 429 → лимит забыт.
    vi.setSystemTime(t0 + 15 * 24 * 60 * 60_000)
    const forgotten = r.forgetStaleLimits(Date.now())
    expect(forgotten).toContainEqual({ providerId: p.id, model: "fast", dimension: "rpm" })
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm).toBeUndefined()

    // Заголовочный лимит (source="headers") НЕ протухает никогда.
    r.applyRateLimitHeaders(p.id, "fast", "k1", { tpm: { limit: 5 } }, Date.now())
    expect(r.profileSnapshot(p.id, "fast")!.limits.tpm).toMatchObject({ limit: 5, source: "headers" })
    vi.setSystemTime(t0 + 60 * 24 * 60 * 60_000)
    const forgotten2 = r.forgetStaleLimits(Date.now())
    expect(forgotten2.some((f) => f.dimension === "tpm")).toBe(false)
    expect(r.profileSnapshot(p.id, "fast")!.limits.tpm).toMatchObject({ limit: 5, source: "headers" })
  })
})

// ===========================================================================
// 9. Миграция §1.3 — legacy learnedQuotaTokens двух ключей → профиль с максимумом
// ===========================================================================
describe("§6.9 миграция легаси-полей (§1.3)", () => {
  it("берётся максимум лимита пары, счётчики ключей сохранены", () => {
    const r = new PoolRotator()
    const mkRow = (keyId: string, learned: number, hits: number, windowTokens: number): EndpointStateRow => ({
      stateKey: endpointStateKey("prov", "fast", keyId),
      providerId: "prov",
      model: "fast",
      keyId,
      avgTps: 100,
      avgTtftMs: 50,
      avgLatencyMs: 200,
      tasksDone: 10,
      tasksFailed: 1,
      workerTokens: windowTokens,
      consecutiveFailures: 0,
      breakerOpenUntil: 0,
      lastHealth: "ok",
      lastDetail: null,
      lastUsedAt: Date.now(),
      windowStartedAt: Date.now(),
      windowTokens,
      windowBestTps: 100,
      throttled: 0,
      throttledTps: 0,
      quotaHeldUntil: 0,
      learnedQuotaTokens: learned,
      quotaHits: hits,
      probeTokens: 0,
      windowRequests: 0,
      heldUntilByDim: null,
      updatedAt: Date.now(),
    })

    // Два ключа одной пары с РАЗНЫМИ легаси-лимитами и потреблением.
    r.restore([mkRow("k1", 800, 2, 300), mkRow("k2", 1200, 1, 700)])
    const created = r.migrateLegacyQuotaLimits()
    expect(created).toBe(1)

    // Профиль пары получил МАКСИМУМ (1200) как ближайший к истинному лимиту окна.
    const prof = r.profileSnapshot("prov", "fast")!
    expect(prof.limits["tokens-day"]).toMatchObject({ limit: 1200, source: "429" })

    // Потребление ключей осталось РАЗДЕЛЬНЫМ.
    expect(r.snapshot("prov", "fast", "k1")!.windowTokens).toBe(300)
    expect(r.snapshot("prov", "fast", "k2")!.windowTokens).toBe(700)
  })
})

// ===========================================================================
// 10. Парсер заголовков §2.5 — таблица форматов
// ===========================================================================
describe("§6.10 parseRateLimitHeaders (§2.5)", () => {
  const now = new Date("2026-01-01T12:00:00Z").getTime()

  it("OpenAI-стиль: reset-длительность 6m59s → tokens-day, короткий reset → rpm", () => {
    const h = new Headers({
      "x-ratelimit-limit-requests": "30",
      "x-ratelimit-remaining-requests": "29",
      "x-ratelimit-reset-requests": "1s",
      "x-ratelimit-limit-tokens": "1000000",
      "x-ratelimit-remaining-tokens": "999000",
      "x-ratelimit-reset-tokens": "6m59s",
    })
    const out = parseRateLimitHeaders(h, now)
    expect(out.rpm).toMatchObject({ limit: 30, remaining: 29 })
    expect(out.rpm!.resetMs).toBe(1000)
    expect(out["tokens-day"]).toMatchObject({ limit: 1_000_000, remaining: 999_000 })
  })

  it("Д33/Д34: живые заголовки ВСЕХ пяти моделей Groq → rpd + tpm, rpm не объявлен", () => {
    // Снято живыми запросами к API 2026-08-01. Проверяем каждую модель отдельно:
    // лимиты у них разные, и нужна уверенность, что дело не в одной «особенной».
    // Общее для всех: limit-requests — СУТОЧНЫЙ (limit × reset = ровно 24 ч),
    // limit-tokens — МИНУТНЫЙ, а RPM не приходит ни в одном заголовке.
    const live = [
      { model: "openai/gpt-oss-120b", req: [1000, 999, "1m26.4s"], tok: [8000, 7923, "577ms"] },
      { model: "groq/compound-mini", req: [250, 249, "5m45.6s"], tok: [70000, 69990, "8ms"] },
      { model: "allam-2-7b", req: [7000, 6999, "12.342s"], tok: [6000, 5987, "130ms"] },
      { model: "llama-3.3-70b-versatile", req: [1000, 998, "2m52.8s"], tok: [12000, 8807, "15.965s"] },
      { model: "qwen/qwen3.6-27b", req: [1000, 999, "1m26.4s"], tok: [8000, 7984, "120ms"] },
    ] as const
    for (const { model, req, tok } of live) {
      const h = new Headers({
        "x-ratelimit-limit-requests": String(req[0]),
        "x-ratelimit-remaining-requests": String(req[1]),
        "x-ratelimit-reset-requests": String(req[2]),
        "x-ratelimit-limit-tokens": String(tok[0]),
        "x-ratelimit-remaining-tokens": String(tok[1]),
        "x-ratelimit-reset-tokens": String(tok[2]),
      })
      const out = parseRateLimitHeaders(h, now)
      // Суточный лимит запросов распознан как rpd, а НЕ как rpm.
      expect(out.rpd, model).toMatchObject({ limit: req[0] })
      expect(out.rpm, model).toBeUndefined()
      // Токеновый лимит — минутный.
      expect(out.tpm, model).toMatchObject({ limit: tok[0] })
      expect(out["tokens-day"], model).toBeUndefined()
      expect(out["tokens-week"], model).toBeUndefined()
    }
  })

  it("RFC-draft: reset в секундах → rpm", () => {
    const h = new Headers({ "ratelimit-limit": "100", "ratelimit-remaining": "50", "ratelimit-reset": "30" })
    const out = parseRateLimitHeaders(h, now)
    expect(out.rpm).toMatchObject({ limit: 100, remaining: 50 })
    expect(out.rpm!.resetMs).toBe(30_000)
  })

  it("Anthropic-стиль: reset ISO-датой → rpd, короткий токеновый reset → tpm", () => {
    const iso = new Date(now + 2 * 60 * 60_000).toISOString()
    const h = new Headers({
      "anthropic-ratelimit-requests-limit": "1000",
      "anthropic-ratelimit-requests-reset": iso,
      "anthropic-ratelimit-tokens-limit": "500000",
      "anthropic-ratelimit-tokens-reset": "10s",
    })
    const out = parseRateLimitHeaders(h, now)
    expect(out.rpd).toMatchObject({ limit: 1000 })
    expect(out.rpd!.resetMs).toBeGreaterThan(90_000)
    expect(out.tpm).toMatchObject({ limit: 500_000 })
  })

  it("epoch-секунды в reset распознаются, кривые значения игнорируются", () => {
    const h = new Headers({
      "x-ratelimit-limit-requests": "not-a-number", // кривое → игнор
      "x-ratelimit-limit-tokens": "2000",
      "x-ratelimit-reset-tokens": String(Math.floor(now / 1000) + 30), // epoch s
    })
    const out = parseRateLimitHeaders(h, now)
    expect(out.rpm).toBeUndefined()
    expect(out.rpd).toBeUndefined()
    expect(out.tpm).toMatchObject({ limit: 2000 })
    expect(out.tpm!.resetMs).toBe(30_000)
  })
})

// ===========================================================================
// 11. Приоритет заголовков §2.5 — headers > 429, remaining синхронизирует used
// ===========================================================================
describe("§6.11 приоритет заголовочного лимита над 429", () => {
  it("headers-лимит не затирается последующим 429; remaining задаёт used", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["k1"])

    // Сначала грубый 429-лимит по потреблению окна = 800.
    req(r, p.id, "fast", "k1", { latencyMs: 10, workerTokens: 800 })
    r.recordFailure(p.id, "fast", "k1", "quota", "daily quota", 2 * 60 * 60_000)
    expect(r.profileSnapshot(p.id, "fast")!.limits["tokens-day"]).toMatchObject({ limit: 800, source: "429" })

    // Пришёл авторитетный заголовок → лимит = 1M, source=headers, remaining задаёт used.
    r.applyRateLimitHeaders(
      p.id,
      "fast",
      "k1",
      { "tokens-day": { limit: 1_000_000, remaining: 400_000 } },
      Date.now(),
    )
    const prof1 = r.profileSnapshot(p.id, "fast")!
    expect(prof1.limits["tokens-day"]).toMatchObject({ limit: 1_000_000, source: "headers" })
    expect(r.snapshot(p.id, "fast", "k1")!.windowTokens).toBe(600_000) // used = 1M − 400K

    // Последующий 429 НЕ перетирает заголовочный лимит EWMA-значением.
    r.recordFailure(p.id, "fast", "k1", "quota", "daily quota", 2 * 60 * 60_000)
    const prof2 = r.profileSnapshot(p.id, "fast")!
    expect(prof2.limits["tokens-day"]).toMatchObject({ limit: 1_000_000, source: "headers" })
  })
})

// ===========================================================================
// 12. Дискавери §2.6 — паспорт модели + начальный замер лимитов из заголовков
// ===========================================================================
describe("§6.12 дискавери и начальный замер (§2.6)", () => {
  function providerFor(): LLMProvider {
    return validateProvider({
      id: "disc",
      protocol: "openai",
      baseUrl: "http://mock/v1",
      model: "m",
      limits: { requestTimeoutMs: 5_000, maxConcurrent: 2, rpm: 0 },
    })!
  }

  function mockModelsResponse(body: unknown): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })),
    )
  }

  it("парсит паспорт OpenRouter-стиля: контекст, max output, фичи, цена", async () => {
    mockModelsResponse({
      data: [
        {
          id: "vendor/model-a",
          display_name: "Model A",
          context_length: 131_072,
          top_provider: { max_completion_tokens: 8_192 },
          capabilities: { vision: true, function_calling: true, json_mode: true },
          pricing: { prompt: "0.0000005", completion: "0.0000015" },
          owned_by: "vendor",
        },
      ],
    })
    const models = await discoverModels(providerFor())
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      id: "vendor/model-a",
      contextTokens: 131_072,
      maxOutputTokens: 8_192,
      ownedBy: "vendor",
    })
    expect(models[0].features).toMatchObject({ vision: true, tools: true, jsonMode: true })
    expect(models[0].pricing).toMatchObject({ prompt: 0.0000005, completion: 0.0000015 })
  })

  it("модель без метаданных → только id, без ошибок", async () => {
    mockModelsResponse({ data: [{ id: "bare-model" }] })
    const models = await discoverModels(providerFor())
    expect(models).toHaveLength(1)
    expect(models[0].id).toBe("bare-model")
    expect(models[0].contextTokens).toBeUndefined()
    expect(models[0].maxOutputTokens).toBeUndefined()
    expect(models[0].features).toBeUndefined()
  })

  it("начальный замер: заголовки пробы заполняют профиль пары до первой задачи", () => {
    const r = new PoolRotator()
    // Проба вернула x-ratelimit-* → профиль наполнен без единого 429.
    const probeHeaders = new Headers({
      "x-ratelimit-limit-requests": "30",
      "x-ratelimit-reset-requests": "1s",
      "x-ratelimit-limit-tokens": "1000000",
      "x-ratelimit-reset-tokens": "1h",
    })
    r.applyRateLimitHeaders("disc", "m", "k1", parseRateLimitHeaders(probeHeaders))
    const prof = r.profileSnapshot("disc", "m")!
    expect(prof.limits.rpm).toMatchObject({ limit: 30, source: "headers" })
    expect(prof.limits["tokens-day"]).toMatchObject({ limit: 1_000_000, source: "headers" })

    // Провайдер БЕЗ заголовков → профиль пуст, ошибок нет.
    r.applyRateLimitHeaders("disc", "m2", "k1", parseRateLimitHeaders(new Headers()))
    expect(r.profileSnapshot("disc", "m2")).toBeNull()
  })
})

// ===========================================================================
// Н2. Токены учитываются ПО ИТЕРАЦИЯМ (noteUsage), не всплеском в recordSuccess
// ===========================================================================
describe("Н2 (TZ-rotation-audit): per-iteration token accounting", () => {
  it("задача из 3 итераций по 1000 токенов → tpm-потребление растёт по факту, без двойного учёта", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider(["fast"], ["k1"])
    // Заголовочный tpm-лимит, чтобы размерность была видна в снимке dims.
    r.applyRateLimitHeaders(p.id, "fast", "k1", { tpm: { limit: 100_000 } }, Date.now())

    const tpmUsed = () => r.snapshot(p.id, "fast", "k1")!.dims.find((d) => d.dimension === "tpm")!.used

    // Три итерации: каждая noteUsage добавляет токены в окно tpm ПО ФАКТУ.
    r.noteRequestStart(p.id, "fast", "k1")
    r.noteUsage(p.id, "fast", "k1", 1000)
    expect(tpmUsed()).toBe(1000) // параллельная задача уже видит расход в ходе задачи
    r.noteRequestStart(p.id, "fast", "k1")
    r.noteUsage(p.id, "fast", "k1", 1000)
    expect(tpmUsed()).toBe(2000)
    r.noteRequestStart(p.id, "fast", "k1")
    r.noteUsage(p.id, "fast", "k1", 1000)
    expect(tpmUsed()).toBe(3000)

    // Завершение задачи: recordSuccess НЕ добавляет токены в окна повторно.
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 300, workerTokens: 3000 })
    expect(tpmUsed()).toBe(3000) // без двойного учёта
    // Накопительная статистика workerTokens ведётся recordSuccess.
    expect(r.snapshot(p.id, "fast", "k1")!.workerTokens).toBe(3000)
  })
})
