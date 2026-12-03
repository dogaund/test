import { describe, it, expect, afterEach, vi } from "vitest"
import {
  PoolRotator,
  endpointStateKey,
  DEFAULT_QUOTA_WINDOW,
  type ResolvedEndpoint,
  type PoolSelectOptions,
} from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderModel, ProviderKey, RotationStrategy } from "../lib/mcp-hub/delegate/types"
import { PROBE_MAX_TOKENS } from "../lib/mcp-hub/delegate/llm-client"

// keyEntryPresent считывает process.env[key.env]; выставляем перед тестами.
process.env.TEST_KEY = "sk-test"

const POOL_ID = "quota-pool"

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

afterEach(() => {
  vi.useRealTimers()
})

describe("Квотные (жёсткие) лимиты (§2)", () => {
  it("квотный 429 автообучает лимит по потреблению окна и удерживает эндпоинт", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    // Наработали 1000 токенов в окне (Н2: потребление учитывается noteUsage по итерациям).
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200, workerTokens: 1000 })
    r.noteUsage(p.id, "fast", "k1", 1000)
    // Ловим квотный 429 с большим Retry-After.
    const outcome = r.recordFailure(p.id, "fast", "k1", "quota", "daily limit", 6 * 60 * 60_000)
    expect(outcome.quotaHeld).toBe(true)

    const snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.learnedQuotaTokens).toBe(1000) // первый хит = фактическое потребление
    expect(snap.quotaHits).toBe(1)
    expect(snap.quotaHeldUntil).toBeGreaterThan(Date.now())
  })

  it("удержанный по квоте эндпоинт исключается из выбора (§2.3)", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    const cands = candidatesOf(p)
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200, workerTokens: 500 })
    r.recordFailure(p.id, "fast", "k1", "quota", "TPD", 6 * 60 * 60_000)

    // fast на квоте → выбираем slow.
    expect(r.usabilityOf(cands, endpointStateKey(p.id, "fast", "k1"), opts("failover"))).toBe("quota")
    const pick = r.select(POOL_ID, cands, opts("failover"))
    expect(pick).not.toBeNull()
    expect(pick!.model.id).toBe("slow")
  })

  it("повторный квотный хит уточняет лимит по EWMA (α=0.5) и растит quotaHits", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    // Календарный (дневной) токен-лимит: длинный Retry-After классифицирует §2.1 как tokens-day.
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200, workerTokens: 1000 })
    r.noteUsage(p.id, "fast", "k1", 1000)
    r.recordFailure(p.id, "fast", "k1", "quota", "daily quota", 6 * 60 * 60_000)
    // Ещё поработали (успех снимает удержание, окно то же) → потребление 1500.
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 100, workerTokens: 500 })
    r.noteUsage(p.id, "fast", "k1", 500)
    r.recordFailure(p.id, "fast", "k1", "quota", "daily quota", 6 * 60 * 60_000)

    const snap = r.snapshot(p.id, "fast", "k1")!
    // EWMA: round(1000*0.5 + 1500*0.5) = 1250
    expect(snap.learnedQuotaTokens).toBe(1250)
    expect(snap.quotaHits).toBe(2)
  })

  it("Н10: успех параллельной задачи НЕ снимает календарное (rpd) удержание", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    // Задача Б поймала дневной (rpd) 429 → календарное удержание эндпоинта.
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 50 })
    const res = r.recordFailure(p.id, "fast", "k1", "quota", "rate limit: requests per day exceeded", 6 * 60 * 60_000)
    expect(res.quotaDim).toBe("rpd")
    let snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.heldUntilByDim.rpd).toBeGreaterThan(Date.now())
    const held = snap.heldUntilByDim.rpd!

    // Гонка: задача А, стартовавшая до исчерпания, завершается успехом ПОСЛЕ hold Б.
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 50 })
    snap = r.snapshot(p.id, "fast", "k1")!
    // Н10: rpd-hold переживает успех (снимается только rollWindow / remaining>0),
    // иначе следующий запрос ловил бы гарантированный 429.
    expect(snap.heldUntilByDim.rpd).toBe(held)
  })

  it("Н10: успех снимает минутное (rpm/tpm) удержание, но не календарное", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 50 })
    // Минутный (rpm) hold и календарный (rpd) hold одновременно (оба через квотный путь).
    r.recordFailure(p.id, "fast", "k1", "quota", "too many requests per minute", 30_000)
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per day exceeded", 6 * 60 * 60_000)
    let snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.heldUntilByDim.rpm).toBeGreaterThan(Date.now())
    expect(snap.heldUntilByDim.rpd).toBeGreaterThan(Date.now())

    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 50 })
    snap = r.snapshot(p.id, "fast", "k1")!
    // Минутное снято успехом, календарное сохранилось.
    expect(snap.heldUntilByDim.rpm ?? 0).toBe(0)
    expect(snap.heldUntilByDim.rpd).toBeGreaterThan(Date.now())
  })

  it("успешная ПРОБА (кнопка «Проверить подключение») снимает квотный бан и все удержания", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    // Наловили и календарный (rpd), и минутный (rpm) hold — эндпоинт «забанен».
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 50, workerTokens: 1000 })
    r.noteUsage(p.id, "fast", "k1", 1000)
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per day exceeded", 6 * 60 * 60_000)
    r.recordFailure(p.id, "fast", "k1", "quota", "too many requests per minute", 30_000)
    let snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.quotaHeldUntil > Date.now() || snap.heldUntilByDim.rpd! > Date.now()).toBe(true)
    expect(snap.heldUntilByDim.rpm).toBeGreaterThan(Date.now())

    // Явная проба вернулась ok → провайдер снова принимает запросы: снимаем ВСЕ
    // удержания (в отличие от recordSuccess, который бережёт календарный hold).
    r.setProbeResult(p.id, "fast", "k1", "ok", undefined, 120, { genMs: 1000, ttftMs: 50, outputTokens: 40 })
    snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.quotaHeldUntil).toBe(0)
    expect(snap.heldUntilByDim.rpd ?? 0).toBe(0)
    expect(snap.heldUntilByDim.rpm ?? 0).toBe(0)
    expect(snap.throttled).toBe(false)
    // Брейкер тоже закрыт — эндпоинт снова выбирается ротацией.
    expect(snap.breakerOpenUntil).toBe(0)
  })

  it("ленивая ротация окна сбрасывает потребление и снимает удержание после сброса (§2.4)", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"))
    const r = new PoolRotator()
    r.setQuotaConfigResolver(() => ({ ...DEFAULT_QUOTA_WINDOW, window: "day", resetHour: 0 }))
    const p = makeProvider()

    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200, workerTokens: 1000 })
    r.noteUsage(p.id, "fast", "k1", 1000)
    r.recordFailure(p.id, "fast", "k1", "quota", "daily quota", 6 * 60 * 60_000)
    let snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.windowTokens).toBe(1000)
    expect(snap.quotaHeldUntil).toBeGreaterThan(Date.now())

    // Перематываем за сброс окна (00:00 UTC следующих суток).
    vi.setSystemTime(new Date("2026-01-02T01:00:00Z"))
    snap = r.snapshot(p.id, "fast", "k1")! // snapshot вызывает rollWindow
    expect(snap.windowTokens).toBe(0)
    expect(snap.quotaHeldUntil).toBe(0)
    expect(snap.throttled).toBe(false)
    // Выученный лимит переживает сброс окна (знание не теряется).
    expect(snap.learnedQuotaTokens).toBe(1000)
  })
})

describe("«Мягкий» лимит — замедление (§3)", () => {
  it("падение скорости ниже порога SLOWDOWN_CONSECUTIVE раз подряд помечает throttled", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    // Три быстрых замера задают пик окна (~200 ток/с) и добивают минимум сэмплов.
    for (let i = 0; i < 3; i++) {
      r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200 })
    }
    expect(r.snapshot(p.id, "fast", "k1")!.throttled).toBe(false)
    // Детект работает по скользящей медиане 5 замеров: одиночные медленные
    // выбросы игнорируются, нужно чтобы медленных стало большинство буфера.
    // 4 медленных подряд (20 ток/с < 0.4×200=80) → 2 медленные медианные
    // оценки подряд → throttled.
    for (let i = 0; i < 4; i++) {
      r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 20 })
    }

    const snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.throttled).toBe(true)
    expect(snap.throttledTps).toBeGreaterThan(0)
    // Диагностика пригодности отражает замедление.
    expect(r.usabilityOf(candidatesOf(p), endpointStateKey(p.id, "fast", "k1"), opts("adaptive-speed"))).toBe(
      "throttled",
    )
  })

  it("восстановление скорости снимает пометку throttled", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    for (let i = 0; i < 3; i++) r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200 })
    // 4 медленных → медиана-5 фиксирует замедление (2 медленные оценки подряд).
    for (let i = 0; i < 4; i++) r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 20 })
    expect(r.snapshot(p.id, "fast", "k1")!.throttled).toBe(true)
    // Восстановление: быстрые замеры должны снова стать большинством буфера
    // медианы (3 из 5) — тогда сглаженная оценка возвращается к норме.
    for (let i = 0; i < 3; i++) r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200 })
    expect(r.snapshot(p.id, "fast", "k1")!.throttled).toBe(false)
  })
})

describe("Активные пробы — учёт результатов (§4.4)", () => {
  it("успешная проба обновляет скорость и учитывает токены в windowTokens и probeTokens", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    const held = r.setProbeResult(
      p.id,
      "fast",
      "k1",
      "ok",
      undefined,
      120,
      { genMs: 500, ttftMs: 80, outputTokens: 50 },
      { tokens: 12 },
    )
    expect(held).toBe(false)
    const snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.avgTps).toBeGreaterThan(0) // холодный seed по пробе
    expect(snap.probeTokens).toBe(12)
    expect(snap.windowTokens).toBe(12) // пробы — реальное потребление квоты
  })

  it("квотный 429 в пробе ставит удержание, не теряя рабочей задачи (§4.4)", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    // Наработали окно рабочими вызовами (Н2: потребление через noteUsage).
    r.recordSuccess(p.id, "fast", "k1", { latencyMs: 100, genMs: 1000, outputTokens: 200, workerTokens: 800 })
    r.noteUsage(p.id, "fast", "k1", 800)
    const held = r.setProbeResult(p.id, "fast", "k1", "quota", "daily", undefined, undefined, {
      tokens: 1,
      retryAfterMs: 3 * 60 * 60_000,
    })
    expect(held).toBe(true)
    const snap = r.snapshot(p.id, "fast", "k1")!
    expect(snap.quotaHeldUntil).toBeGreaterThan(Date.now())
    expect(snap.quotaHits).toBe(1)
    expect(snap.learnedQuotaTokens).toBe(800) // лимит пойман пробой по потреблению окна
    expect(snap.probeTokens).toBe(1)
  })
})

describe("Н8: ручные (declared) лимиты модели", () => {
  function providerWithDeclared(declared: ProviderModel["declaredLimits"]): LLMProvider {
    return makeProvider({
      models: [{ id: "fast", enabled: true, contextTokens: 128_000, declaredLimits: declared }],
    })
  }

  it("засевает профиль пары при выборе с source=declared (профиль не стартует «вслепую»)", () => {
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpm: 1000, rpd: 250 })
    // select → usable() → seedDeclaredLimits.
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    const prof = r.profileSnapshot(p.id, "fast")!
    expect(prof.limits.rpm).toMatchObject({ limit: 1000, source: "declared" })
    expect(prof.limits.rpd).toMatchObject({ limit: 250, source: "declared" })
  })

  it("снятие ручного лимита по оси → declared очищается, побеждает сервер (headers)", () => {
    const r = new PoolRotator()
    const withTpm = providerWithDeclared({ tpm: 6000 })
    r.select(POOL_ID, candidatesOf(withTpm), opts("adaptive-speed"))
    r.applyRateLimitHeaders(withTpm.id, "fast", "k1", { tpm: { limit: 8000 } })
    // declared (6000) > headers (8000): вручную побеждает.
    expect(r.profileSnapshot(withTpm.id, "fast")!.limits.tpm).toMatchObject({ limit: 6000, source: "declared" })

    // Оператор стёр ручной tpm (конфиг без tpm). Повторный select пере-засевает.
    const noTpm = providerWithDeclared({})
    r.select(POOL_ID, candidatesOf(noTpm), opts("adaptive-speed"))

    // Ожидание: stale declared стёрт, победил сервер 8000.
    expect(r.profileSnapshot(noTpm.id, "fast")!.limits.tpm).toMatchObject({ limit: 8000, source: "headers" })
  })

  it("снятие последнего ручного лимита без других источников → ось исчезает", () => {
    const r = new PoolRotator()
    r.select(POOL_ID, candidatesOf(providerWithDeclared({ rph: 500 })), opts("adaptive-speed"))
    expect(r.profileSnapshot(makeProvider({}).id, "fast")!.limits.rph).toMatchObject({ source: "declared" })
    r.select(POOL_ID, candidatesOf(providerWithDeclared({})), opts("adaptive-speed"))
    expect(r.profileSnapshot(makeProvider({}).id, "fast")!.limits.rph).toBeUndefined()
  })

  it("429 НЕ перетирает declared (приоритет declared > 429-EWMA)", () => {
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpd: 250 })
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    // Наберём потребление больше объявленного и поймаем rpd-429.
    for (let i = 0; i < 300; i++) r.noteRequestStart(p.id, "fast", "k1")
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per day exceeded", 6 * 60 * 60_000)
    const prof = r.profileSnapshot(p.id, "fast")!
    // declared сохранился — 429 не понизил и не сменил источник.
    expect(prof.limits.rpd).toMatchObject({ limit: 250, source: "declared" })
  })

  it("declared НЕ перетирается заголовками (приоритет declared > headers)", () => {
    // Н8/§2.5: ручной ввод оператора — максимальный приоритет. Заголовки сервера
    // могут быть искажены (misclassification RPD↔RPM, сбои связи) и не должны
    // молча понижать осознанно введённую цифру.
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpd: 250 })
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    r.applyRateLimitHeaders(p.id, "fast", "k1", { rpd: { limit: 300 } })
    const prof = r.profileSnapshot(p.id, "fast")!
    expect(prof.limits.rpd).toMatchObject({ limit: 250, source: "declared" })
  })

  it("declared не протухает в forgetStaleLimits (это конфиг оператора)", () => {
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpm: 500 })
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    // Промотаем время далеко за LIMIT_FORGET_MS (14 сут).
    const forgotten = r.forgetStaleLimits(Date.now() + 30 * 24 * 60 * 60_000)
    expect(forgotten.find((f) => f.providerId === p.id && f.dimension === "rpm")).toBeUndefined()
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm).toMatchObject({ limit: 500, source: "declared" })
  })

  it("Н8: ручной 0 = безлимит — ось замораживается, headers и 429 её не трогают", () => {
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpm: 0 })
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    // 0 сохраняется как явный declared-безлимит.
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm).toMatchObject({ limit: 0, source: "declared", unlimited: true })

    // Заголовки по этой оси не перетирают безлимит.
    r.applyRateLimitHeaders(p.id, "fast", "k1", { rpm: { limit: 30 } })
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm).toMatchObject({ limit: 0, unlimited: true })

    // 429 по этой оси тоже не обучает.
    for (let i = 0; i < 5; i++) r.noteRequestStart(p.id, "fast", "k1")
    r.recordFailure(p.id, "fast", "k1", "quota", "rate limit reached for requests per minute", 5_000)
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm).toMatchObject({ limit: 0, source: "declared", unlimited: true })
  })

  it("Н8: безлимитная ось не блокирует выбор эндпоинта", () => {
    const r = new PoolRotator()
    // rpm безлимитен, но rpd задан — проверяем, что rpm сам по себе не блокирует.
    const p = providerWithDeclared({ rpm: 0 })
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    // Много запросов в минуту: при обычном лимите rpm это бы заблокировало, но ось безлимитна.
    for (let i = 0; i < 1000; i++) r.noteRequestStart(p.id, "fast", "k1")
    const picked = r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    expect(picked).not.toBeNull()
  })

  it("Н8: 429 НЕ понижает declared — ручной лимит неприкосновенен", () => {
    // Решение оператора (стр. Н8): ручной declared имеет максимальный приоритет и
    // не трогается обучением. Даже если провайдер отвечает 429 раньше объявленного
    // порога, declared остаётся как есть — оператор ввёл его осознанно.
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpm: 30 })
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm).toMatchObject({ limit: 30, source: "declared" })

    // Ранний минутный 429 при 12 запросах — declared НЕ должен сдвинуться.
    for (let i = 0; i < 12; i++) r.noteRequestStart(p.id, "fast", "k1")
    r.recordFailure(p.id, "fast", "k1", "quota", "rate limit reached for requests per minute", 5_000)

    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm).toMatchObject({ limit: 30, source: "declared" })
  })

  it("Д34: 429 не ПОВЫШАЕТ declared (защита Н8 от шумной оценки сохранена)", () => {
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpm: 30 })
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    // 429 после 40 запросов: наблюдение ВЫШЕ объявленного — осознанный ввод
    // оператора важнее, поднимать лимит по нему нельзя.
    for (let i = 0; i < 40; i++) r.noteRequestStart(p.id, "fast", "k1")
    r.recordFailure(p.id, "fast", "k1", "quota", "rate limit reached for requests per minute", 5_000)
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm).toMatchObject({ limit: 30, source: "declared" })
  })

  it("Д34: объявленный rpm включает минутный пейсер (иначе залпы уходят к провайдеру)", () => {
    // Groq не сообщает RPM ни в одном заголовке, поэтому без declared пейсер
    // молчал: интервал между запросами не выдерживался вообще.
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpm: 30 })
    const c = candidatesOf(p)[0]
    r.select(POOL_ID, [c], opts("adaptive-speed"))
    const now = Date.now()
    r.noteRequestStart(p.id, "fast", "k1", now)
    // 60000/30 = 2000 мс между запросами, плюс запас PACE_FACTOR (5%) = 2100 мс.
    // Запас намеренный — страхует расхождение часов с провайдером. Существенно
    // здесь то, что старт ОТКЛАДЫВАЕТСЯ на интервал порядка 1/rpm, а не на 60 мс,
    // как это было при ошибочно выученном rpm=1000.
    const until = r.pacedUntil(p.id, "fast", "k1", now)
    expect(until).toBeGreaterThan(now)
    expect(until - now).toBeGreaterThanOrEqual(2_000)
    expect(until - now).toBeLessThanOrEqual(2_500)
  })

  it("Д34: seedDeclaredFor засевает лимиты для путей мимо select() (фоновые пробы)", () => {
    // Пробы вызывают probeProvider напрямую, минуя select()/usable(), где раньше
    // жил единственный засев. Из-за этого профиль оставался без rpm, и пейсер
    // молчал: живой замер до правки — 10 проб с интервалом 230 мс (237 запросов/мин
    // при лимите 30). Проверяем и идемпотентность: засев зовётся на каждой пробе.
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpm: 30 })
    const c = candidatesOf(p)[0]
    expect(r.profileSnapshot(p.id, "fast")).toBeFalsy()

    r.seedDeclaredFor(c)
    expect(r.profileSnapshot(p.id, "fast")!.limits.rpm).toMatchObject({ limit: 30, source: "declared" })

    // Пейсер получил интервал именно из засеянного профиля.
    const now = Date.now()
    r.noteRequestStart(p.id, "fast", "k1", now)
    expect(r.pacedUntil(p.id, "fast", "k1", now)).toBeGreaterThan(now)

    // Повторный засев ничего не меняет и не плодит dirty-строк.
    r.takeDirtyProfileRows()
    r.seedDeclaredFor(c)
    expect(r.takeDirtyProfileRows()).toHaveLength(0)
  })

  it("повторный select идемпотентен: не плодит dirty-профили для неизменного declared", () => {
    const r = new PoolRotator()
    const p = providerWithDeclared({ rpm: 100 })
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    r.takeDirtyProfileRows() // сбросили после первого засева
    r.select(POOL_ID, candidatesOf(p), opts("adaptive-speed"))
    expect(r.takeDirtyProfileRows()).toHaveLength(0)
  })
})

describe("персистентность: restoreProfiles пере-резолвит по актуальному приоритету", () => {
  it("строка из БД со старым победителем (headers) → после restore побеждает declared", () => {
    const r = new PoolRotator()
    // Эмулируем строку, записанную ДО смены приоритета: source=headers,
    // но в bySource лежит и declared=30, и headers=1000. Новый приоритет
    // (declared > headers) обязан выбрать declared при загрузке.
    const limits = {
      rpm: {
        limit: 1000,
        hits: 0,
        source: "headers",
        updatedAt: 1,
        bySource: { declared: { limit: 30, updatedAt: 1 }, headers: { limit: 1000, updatedAt: 2 } },
      },
    }
    r.restoreProfiles([{ profileKey: "test::fast", providerId: "test", model: "fast", limits: JSON.stringify(limits), updatedAt: 1 }])
    const prof = r.profileSnapshot("test", "fast")!
    expect(prof.limits.rpm).toMatchObject({ limit: 30, source: "declared" })
  })

  it("ручной 0 (unlimited) переживает save→load", () => {
    const limits = {
      rpm: {
        limit: 0,
        hits: 0,
        source: "declared",
        updatedAt: 1,
        unlimited: true,
        bySource: { declared: { limit: 0, updatedAt: 1 }, headers: { limit: 500, updatedAt: 2 } },
      },
    }
    const r = new PoolRotator()
    r.restoreProfiles([{ profileKey: "test::fast", providerId: "test", model: "fast", limits: JSON.stringify(limits), updatedAt: 1 }])
    const prof = r.profileSnapshot("test", "fast")!
    expect(prof.limits.rpm).toMatchObject({ limit: 0, source: "declared", unlimited: true })
  })

  it("легаси-строка без bySource остаётся как есть (переучится с ответа)", () => {
    const limits = { rpm: { limit: 250, hits: 3, source: "429", updatedAt: 1 } }
    const r = new PoolRotator()
    r.restoreProfiles([{ profileKey: "test::fast", providerId: "test", model: "fast", limits: JSON.stringify(limits), updatedAt: 1 }])
    const prof = r.profileSnapshot("test", "fast")!
    expect(prof.limits.rpm).toMatchObject({ limit: 250, source: "429" })
  })
})

describe("Д30: фоновая проба резервирует свой бюджет, а не maxOutputTokens модели", () => {
  /**
   * Живой сценарий дефекта: у llama-3.3-70b maxOutputTokens=32768 при tpm=12000.
   * Резерв по максимуму давал `0 + 32769 > 12000` — предиктивный блок на ПУСТОМ
   * окне. В отличие от квотного удержания он не снимается временем, поэтому проба
   * не проходила НИКОГДА: модель простояла без замера 7.6 суток.
   */
  function bigOutputProvider(): LLMProvider {
    return makeProvider({
      models: [{ id: "fast", enabled: true, contextTokens: 128_000, maxOutputTokens: 32_768, declaredLimits: { tpm: 12_000 } }],
    })
  }

  it("на пустом окне расход разрешён даже без явного бюджета", () => {
    const r = new PoolRotator()
    const p = bigOutputProvider()
    const c = candidatesOf(p)[0]
    r.select(POOL_ID, [c], opts("adaptive-speed"))
    // Д74 переписал это ожидание. Раньше здесь стоял `false`: резерв брался
    // полным (32768 против tpm 12000), и блок держался на ПУСТОМ окне. Тот блок
    // и был дефектом — Д30 обошёл его для пробы отдельным бюджетом, но для
    // рабочей задачи модель осталась непригодной. Теперь резерв урезан по
    // остатку окна, поэтому расход на пустом окне проходит без костыля.
    expect(r.backgroundSpendAllowed(c, 1)).toBe(true)
  })

  it("с реальным бюджетом пробы (48 токенов) расход разрешён", () => {
    const r = new PoolRotator()
    const p = bigOutputProvider()
    const c = candidatesOf(p)[0]
    r.select(POOL_ID, [c], opts("adaptive-speed"))
    expect(r.backgroundSpendAllowed(c, 1, Date.now(), PROBE_MAX_TOKENS)) .toBe(true)
  })

  it("бюджет пробы не отменяет РЕАЛЬНО исчерпанный лимит", () => {
    // Ослабление касается только оценки резерва. Если tpm уже выбран расходом,
    // проба обязана остаться заблокированной — иначе мы нарушим лимит провайдера.
    const r = new PoolRotator()
    const p = bigOutputProvider()
    const c = candidatesOf(p)[0]
    r.select(POOL_ID, [c], opts("adaptive-speed"))
    // Минутное окно tpm пополняет noteUsage (по факту итерации), а не recordSuccess.
    r.noteUsage(p.id, "fast", "k1", 11_990)
    expect(r.backgroundSpendAllowed(c, 1, Date.now(), PROBE_MAX_TOKENS)).toBe(false)
  })

  it("резерв рабочей задачи ограничен окном, а не паспортным максимумом", () => {
    // Прежний довод — «задача вправе сгенерировать весь бюджет, занижать оценку
    // рискованно» — снят тем, что резерв теперь не догадка, а ПРЕДЕЛ: то же
    // урезанное значение уходит в запрос как max_tokens, и модель физически не
    // может выдать больше. Превышения лимита это не допускает, а непригодность
    // моделей с maxOutputTokens > tpm — устраняет.
    const r = new PoolRotator()
    const p = bigOutputProvider()
    const c = candidatesOf(p)[0]
    r.select(POOL_ID, [c], opts("adaptive-speed"))
    // Промпт 6000 при tpm 12000: под ответ остаётся меньше паспортных 32768,
    // но остаток положителен — значит запрос допустим.
    expect(r.backgroundSpendAllowed(c, 6_000)).toBe(true)
    // А когда окно реально выбрано расходом, блок обязан сработать.
    r.noteUsage(p.id, "fast", "k1", 11_990)
    expect(r.backgroundSpendAllowed(c, 6_000)).toBe(false)
  })
})
