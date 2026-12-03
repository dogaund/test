/**
 * ТЗ 2.1 (ровный расход календарного бюджета, режим `steady`) и 2.3 (журнал
 * наблюдений практических лимитов `limit_observed`).
 *
 * 2.1: в режиме `steady` к моменту t внутри календарного окна (день/неделя)
 * допустимо израсходовать не больше `лимит × прошедшая_доля_окна × 1.5`.
 * Обгон темпа НЕ проваливает задачу — эндпоинт временно исключается из выбора,
 * а `earliestAvailability` (Н4) отдаёт момент, когда темп «догонит»
 * израсходованное. Режим `burst` (дефолт) сохраняет прежнее поведение.
 *
 * 2.3: каждое РЕАЛЬНОЕ изменение выученного лимита пары попадает в очередь
 * наблюдений (источник, размерность, старое→новое); идемпотентные повторы
 * (пере-засев declared при каждом select) в журнал не попадают.
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import {
  PoolRotator,
  endpointStateKey,
  dayWindowStart,
  DEFAULT_QUOTA_WINDOW,
  type ResolvedEndpoint,
  type PoolSelectOptions,
} from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderKey, ProviderModel, QuotaDimension } from "../lib/mcp-hub/delegate/types"

process.env.TEST_KEY = "sk-test"

const POOL_ID = "budget-pacing-pool"
const DAY_MS = 24 * 60 * 60 * 1000

/** Провайдер с одной парой и (опционально) объявленными лимитами модели. */
function makeProvider(declaredLimits?: Partial<Record<QuotaDimension, number>>): LLMProvider {
  return {
    id: "prov",
    label: "Prov",
    protocol: "openai",
    baseUrl: "http://localhost:9/v1",
    rotation: "failover",
    freeTokens: true,
    keys: [{ id: "k1", env: "TEST_KEY", enabled: true }],
    models: [{ id: "fast", enabled: true, contextTokens: 128_000, declaredLimits }],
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

function opts(extra?: Partial<PoolSelectOptions>): PoolSelectOptions {
  return { strategy: "failover", exploreRatio: 0.15, warmupSuccesses: 3, ...extra }
}

/** Полный цикл одного запроса (старт → успех → освобождение in-flight). */
function req(r: PoolRotator, tokens = 0): void {
  r.noteRequestStart("prov", "fast", "k1")
  if (tokens > 0) r.noteUsage("prov", "fast", "k1", tokens)
  r.recordSuccess("prov", "fast", "k1", { latencyMs: 10 })
  r.noteRequestEnd("prov", "fast", "k1")
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ===========================================================================
// 2.1 — ровный расход дневной квоты
// ===========================================================================
describe("ТЗ 2.1: режим steady выравнивает расход календарного окна", () => {
  it("обгон целевого темпа дня исключает эндпоинт (steady), но не мешает в burst", () => {
    vi.useFakeTimers()
    // 01:00 UTC = прошло 1/24 дневного окна. Дневной лимит 1000 →
    // целевой расход к этому моменту 1000 × (1/24) × 1.5 ≈ 62.5 запроса.
    vi.setSystemTime(new Date("2026-03-02T01:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider({ rpd: 1000 })
    const cands = candidatesOf(p)
    const sk = endpointStateKey("prov", "fast", "k1")

    // Разогреваем 70 запросов за первый час — это уже обгон темпа (70 > 62.5),
    // но далеко до самого лимита (70 ≪ 1000), поэтому предиктивное удержание
    // (§3.3) молчит и блокировать может ТОЛЬКО пейсинг окна.
    for (let i = 0; i < 70; i++) req(r)

    // burst (дефолт): прежнее поведение — тратим свободно.
    expect(r.usabilityOf(cands, sk, opts({ budgetMode: "burst" }))).toBe("ok")
    expect(r.select(POOL_ID, cands, opts({ budgetMode: "burst" }))).not.toBeNull()

    // steady: обогнали темп → эндпоинт временно не пригоден (причина — quota).
    expect(r.usabilityOf(cands, sk, opts({ budgetMode: "steady" }))).toBe("quota")
    expect(r.select(POOL_ID, cands, opts({ budgetMode: "steady" }))).toBeNull()
  })

  it("вместо провала задача ЖДЁТ: earliestAvailability внутри окна, и после ожидания эндпоинт пригоден", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-03-02T01:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider({ rpd: 1000 })
    const cands = candidatesOf(p)
    const sk = endpointStateKey("prov", "fast", "k1")
    for (let i = 0; i < 70; i++) req(r)

    const now = Date.now()
    const at = r.earliestAvailability(cands, opts({ budgetMode: "steady" }), now)
    expect(at).not.toBeNull()
    // Ждать нужно, но недолго и строго внутри текущего дневного окна.
    expect(at!).toBeGreaterThan(now)
    expect(at!).toBeLessThan(dayWindowStart(DEFAULT_QUOTA_WINDOW, now) + DAY_MS)

    // Темп «догнал» израсходованное → эндпоинт снова выбирается.
    vi.setSystemTime(at!)
    expect(r.usabilityOf(cands, sk, opts({ budgetMode: "steady" }))).toBe("ok")
    expect(r.select(POOL_ID, cands, opts({ budgetMode: "steady" }))).not.toBeNull()
  })

  it("в начале окна первый запрос разрешён (пол допуска ≥ 1 единицы)", () => {
    vi.useFakeTimers()
    // Ровно граница дневного окна: прошедшая доля ≈ 0. Без пола любой первый
    // запрос считался бы обгоном темпа и пул был бы мёртв до конца дня.
    vi.setSystemTime(new Date("2026-03-02T00:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider({ rpd: 10 })
    const cands = candidatesOf(p)
    const sk = endpointStateKey("prov", "fast", "k1")
    expect(r.usabilityOf(cands, sk, opts({ budgetMode: "steady" }))).toBe("ok")
    expect(r.select(POOL_ID, cands, opts({ budgetMode: "steady" }))).not.toBeNull()
  })

  it("Д41: в начале ТОКЕНОВОГО окна первый запрос разрешён (пол допуска в токенах, а не в запросах)", () => {
    vi.useFakeTimers()
    // Ровно граница дневного окна: прошедшая доля ≈ 0, поэтому целевой расход
    // ≈ 0 и всё решает пол допуска.
    //
    // Дефект Д41: пол был `Math.max(1, ...)` — ОДНА ЕДИНИЦА в единицах
    // размерности. Для rpd это один запрос (верно), а для tokens-day — один
    // ТОКЕН, тогда как потребность итерации равна промпт + запас под ответ
    // (здесь 20 000 + 4 096 = 24 096). Итог: `0 + 24096 > max(1, ~0)` —
    // эндпоинт держался «quota» ~23 минуты на ПУСТОМ окне при живой квоте.
    // Дефект был латентным: дефолт режима — `burst`, поэтому живой пул не
    // страдал (0 событий hold_wait), но при включении `steady` пул вставал.
    vi.setSystemTime(new Date("2026-03-02T00:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider({ "tokens-day": 1_000_000 })
    const cands = candidatesOf(p)
    const sk = endpointStateKey("prov", "fast", "k1")
    const o = opts({ budgetMode: "steady", neededPromptTokens: 20_000 })

    // Состояние эндпоинта ОБЯЗАНО существовать, иначе проверка ничего не
    // доказывает: usabilityOf при отсутствии состояния пропускает все барьеры
    // и отдаёт "ok" при любой формуле пейсера. При этом расход в окне должен
    // остаться НУЛЕВЫМ — тогда исход решает именно пол допуска.
    r.noteRequestStart("prov", "fast", "k1")
    r.recordSuccess("prov", "fast", "k1", { latencyMs: 10 })
    r.noteRequestEnd("prov", "fast", "k1")

    expect(r.usabilityOf(cands, sk, o)).toBe("ok")
    expect(r.select(POOL_ID, cands, o)).not.toBeNull()
  })

  it("минутные размерности пейсингом окна не управляются (их держит пейсер Н9)", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-03-02T01:00:00Z"))
    const r = new PoolRotator()
    // Объявлен только rpm — календарных лимитов нет, значит steady не при чём.
    const p = makeProvider({ rpm: 60 })
    const cands = candidatesOf(p)
    const sk = endpointStateKey("prov", "fast", "k1")
    for (let i = 0; i < 3; i++) req(r)
    expect(r.usabilityOf(cands, sk, opts({ budgetMode: "steady" }))).toBe("ok")
  })

  it("токеновое дневное окно тоже выравнивается (tokens-day)", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-03-02T01:00:00Z"))
    const r = new PoolRotator()
    // 1 000 000 токенов в день → к 01:00 целевой расход ≈ 62 500.
    const p = makeProvider({ "tokens-day": 1_000_000 })
    const cands = candidatesOf(p)
    const sk = endpointStateKey("prov", "fast", "k1")
    req(r, 200_000) // сожгли 200k за первый час — сильный обгон темпа
    expect(r.usabilityOf(cands, sk, opts({ budgetMode: "burst" }))).toBe("ok")
    expect(r.usabilityOf(cands, sk, opts({ budgetMode: "steady" }))).toBe("quota")
  })

  it("момент освобождения токенового окна считается по ТОЙ ЖЕ потребности, что и блокировка (без холостых пробуждений)", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-03-02T01:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider({ "tokens-day": 1_000_000 })
    const cands = candidatesOf(p)
    const sk = endpointStateKey("prov", "fast", "k1")
    // Потребность следующей итерации — промпт + запас под ответ (24 096 токенов),
    // а не «одна единица»: если release считать по +1, задача просыпается раньше,
    // снова получает блокировку и крутится в requeue-цикле.
    const o = opts({ budgetMode: "steady", neededPromptTokens: 20_000 })
    req(r, 200_000)
    expect(r.usabilityOf(cands, sk, o)).toBe("quota")

    const now = Date.now()
    const at = r.earliestAvailability(cands, o, now)
    expect(at).not.toBeNull()
    expect(at!).toBeLessThan(dayWindowStart(DEFAULT_QUOTA_WINDOW, now) + DAY_MS)
    vi.setSystemTime(at!)
    // Пробуждение честное: с первого раза пригоден, повторного ожидания нет.
    expect(r.usabilityOf(cands, sk, o)).toBe("ok")
    expect(r.select(POOL_ID, cands, o)).not.toBeNull()
  })
})

// ===========================================================================
// 2.3 — журнал наблюдений практических лимитов
// ===========================================================================
describe("ТЗ 2.3: наблюдения лимитов (limit_observed)", () => {
  it("429 даёт наблюдение с размерностью, источником и переходом 0 → выученный лимит", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-03-02T01:00:00Z"))
    const r = new PoolRotator()
    makeProvider()
    for (let i = 0; i < 3; i++) req(r)
    r.recordFailure("prov", "fast", "k1", "quota", "requests per minute", null)

    const obs = r.takeLimitObservations()
    expect(obs).toHaveLength(1)
    expect(obs[0]).toMatchObject({
      providerId: "prov",
      model: "fast",
      dimension: "rpm",
      source: "429",
      from: 0,
      to: 3,
    })
    // Очередь очищена — второй забор пустой (события не дублируются в журнале).
    expect(r.takeLimitObservations()).toHaveLength(0)
  })

  it("идемпотентный пере-засев declared журнал не засоряет: одно наблюдение на реальное изменение", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-03-02T01:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider({ rpd: 500 })
    const cands = candidatesOf(p)

    // Каждый select() пере-засевает объявленные лимиты, но значение то же.
    r.select(POOL_ID, cands, opts())
    r.select(POOL_ID, cands, opts())
    r.select(POOL_ID, cands, opts())

    const obs = r.takeLimitObservations()
    expect(obs).toHaveLength(1)
    expect(obs[0]).toMatchObject({ dimension: "rpd", source: "declared", from: 0, to: 500 })
  })

  it("заголовки НЕ перекрывают declared — наблюдения нет (Н8: declared > headers)", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-03-02T01:00:00Z"))
    const r = new PoolRotator()
    const p = makeProvider({ rpd: 500 })
    const cands = candidatesOf(p)
    r.select(POOL_ID, cands, opts())
    expect(r.takeLimitObservations()).toHaveLength(1) // declared

    // Заголовки приходят, но declared главнее — профиль не меняется, нового
    // наблюдения не возникает.
    r.applyRateLimitHeaders("prov", "fast", "k1", { rpd: { limit: 900, remaining: 900 } })
    expect(r.takeLimitObservations()).toHaveLength(0)
    expect(r.profileSnapshot("prov", "fast")!.limits.rpd).toMatchObject({ limit: 500, source: "declared" })
  })
})
