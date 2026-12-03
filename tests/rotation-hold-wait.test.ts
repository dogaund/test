/**
 * [unit] Ротация: ожидание hold (лестница деградации, бюджет окна, пороги ожидания).
 *
 * ARCH5 §4.2: тематический доменный набор вместо однотестовых микро-файлов
 * (каждый исходный файл — свой describe: хелперы и хуки остаются в своей области).
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { PoolRotator, endpointStateKey, DEFAULT_QUOTA_WINDOW, type ResolvedEndpoint, type PoolSelectOptions, profileKey } from "@/lib/mcp-hub/delegate/rotation"
import { type LLMProvider, type ProviderModel, type ProviderKey, type RotationStrategy } from "@/lib/mcp-hub/delegate/types"
import { DEFAULT_MAX_HOLD_WAIT_MS, DEFAULT_MAX_HOLD_WAIT_TOTAL_MS } from "@/lib/mcp-hub/delegate/providers-config"

describe("hold-wait", () => {
/**
 * Н4: лестница деградации на уровне PoolRotator.earliestAvailability().
 * Когда select() не находит пригодного эндпоинта (все под удержанием квоты или
 * открытым breaker), сервис спрашивает у ротатора ближайший момент освобождения:
 *   - если он в пределах порога ожидания пула — задача ждёт (hold_wait);
 *   - если контекст не влезает ни в одну модель — ждать бессмысленно (null).
 * Здесь проверяется контракт earliestAvailability(), от которого зависит сервис.
 */

process.env.TEST_KEY = "sk-test"

function makeProvider(overrides?: Partial<LLMProvider>): LLMProvider {
  return {
    id: "test",
    label: "Test",
    protocol: "openai",
    baseUrl: "http://localhost:9999/v1",
    rotation: "adaptive-speed",
    freeTokens: true,
    keys: [{ id: "k1", env: "TEST_KEY", enabled: true }],
    models: [{ id: "fast", enabled: true, contextTokens: 128_000 }],
    capabilities: { maxContextTokens: 128_000, maxOutputTokens: 4_096, vision: false, toolCalling: "native" },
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

describe("Н4: earliestAvailability — лестница деградации", () => {
  it("свежий эндпоинт без удержаний доступен прямо сейчас", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    const now = Date.now()
    const at = r.earliestAvailability(candidatesOf(p), opts("adaptive-speed"), now)
    // Нет состояния → пригоден немедленно.
    expect(at).toBe(now)
  })

  it("минутный (rpm) 429 → освобождение в пределах минуты, задача может ждать", () => {
    vi.useFakeTimers()
    const now = Date.now()
    vi.setSystemTime(now)
    const r = new PoolRotator()
    const p = makeProvider()
    // Единственный эндпоинт ловит минутный лимит.
    r.recordFailure(p.id, "fast", "k1", "quota", "too many requests per minute", 30_000)

    expect(r.select("pool", candidatesOf(p), opts("adaptive-speed"))).toBeNull()
    const at = r.earliestAvailability(candidatesOf(p), opts("adaptive-speed"), now)
    expect(at).not.toBeNull()
    // Освобождение минутного окна — в пределах ~минуты (порог ожидания по умолчанию 90с).
    expect(at! - now).toBeGreaterThan(0)
    expect(at! - now).toBeLessThanOrEqual(90_000)
  })

  it("дневной (rpd) 429 → освобождение по сбросу окна, обычно дольше порога ожидания", () => {
    vi.useFakeTimers()
    const now = Date.parse("2026-01-15T12:00:00Z")
    vi.setSystemTime(now)
    const r = new PoolRotator()
    r.setQuotaConfigResolver(() => ({ ...DEFAULT_QUOTA_WINDOW, window: "day", resetHour: 0 }))
    const p = makeProvider()
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per day exceeded", 6 * 60 * 60_000)

    expect(r.select("pool", candidatesOf(p), opts("adaptive-speed"))).toBeNull()
    const at = r.earliestAvailability(candidatesOf(p), opts("adaptive-speed"), now)
    expect(at).not.toBeNull()
    // До полуночи UTC ~12 часов — это много больше стандартного порога 90с → провал no_provider.
    expect(at! - now).toBeGreaterThan(90_000)
  })

  it("запрос не влезает в контекст ни одной модели → null (ждать бессмысленно)", () => {
    const r = new PoolRotator()
    const p = makeProvider()
    // Требуем больше токенов, чем есть контекста у единственной модели.
    const at = r.earliestAvailability(candidatesOf(p), opts("adaptive-speed", { neededPromptTokens: 500_000 }))
    expect(at).toBeNull()
  })

  it("из двух удержанных берётся МИНИМАЛЬНОЕ время освобождения", () => {
    vi.useFakeTimers()
    const now = Date.now()
    vi.setSystemTime(now)
    const r = new PoolRotator()
    const p = makeProvider({
      models: [
        { id: "fast", enabled: true, contextTokens: 128_000 },
        { id: "slow", enabled: true, contextTokens: 128_000 },
      ],
    } as Partial<LLMProvider>)
    // fast — минутный лимит (освободится скоро), slow — дневной (освободится нескоро).
    r.setQuotaConfigResolver(() => ({ ...DEFAULT_QUOTA_WINDOW, window: "day", resetHour: 0 }))
    r.recordFailure(p.id, "fast", "k1", "quota", "requests per minute", 30_000)
    r.recordFailure(p.id, "slow", "k1", "quota", "requests per day exceeded", 6 * 60 * 60_000)

    const at = r.earliestAvailability(candidatesOf(p), opts("adaptive-speed"), now)
    expect(at).not.toBeNull()
    // Берётся ближайшее (минутное) освобождение, а не дневное.
    expect(at! - now).toBeLessThanOrEqual(90_000)
  })
})
})

describe("hold-wait-budget", () => {
/**
 * Д38: ожидание освобождения лимита не должно быть бессмысленным.
 *
 * Воспроизводит ЗАМЕРЕННЫЙ случай из журнала хаба. Задачи dt_a6b79c07 и
 * dt_e89f7d4f висели 460 и 656 с и обе умерли («квота исчерпана» и «прервана
 * рестартом хаба»), хотя рядом в пуле работали свободные эндпоинты. Причина:
 * у groq/openai/gpt-oss-120b выученный tpm = 8000, а итерация просила ~18000
 * токенов. Проверка `fits()` смотрит только КОНТЕКСТНОЕ окно (131K — влезает),
 * поэтому эндпоинт считался пригодным, `earliestAvailability` возвращала
 * «освободится со следующей минутой» (~60 с) — меньше порога ожидания, и
 * лестница Н4 повторяла hold_wait без предела (23 повтора подряд).
 *
 * Ключевая мысль: обнуление минутного окна тут НЕ помогает — запрос больше
 * самого лимита, значит он не влезет никогда. Такое ожидание надо отсекать
 * сразу честным провалом, а не 11 минутами простоя.
 */

process.env.TEST_KEY = "sk-test"

/** Модели воспроизводят реальную пару groq: узкое и широкое токеновое окно. */
const NARROW = "openai/gpt-oss-120b"
const WIDE = "llama-3.3-70b-versatile"

function makeProvider(models: string[]): LLMProvider {
  return {
    id: "groq",
    label: "Groq",
    protocol: "openai",
    baseUrl: "http://localhost:9999/v1",
    rotation: "adaptive-speed",
    freeTokens: true,
    keys: [{ id: "k1", env: "TEST_KEY", enabled: true }],
    models: models.map((id) => ({ id, enabled: true, contextTokens: 131_072 })),
    capabilities: { maxContextTokens: 131_072, maxOutputTokens: 4_096, vision: false, toolCalling: "native" },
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
  return { strategy: "adaptive-speed" as RotationStrategy, exploreRatio: 0.15, warmupSuccesses: 3, ...extra }
}

/** Засев выученных лимитов тем же путём, каким их восстанавливает хаб из БД. */
function seedTpm(r: PoolRotator, model: string, tpm: number): void {
  r.restoreProfiles([
    {
      profileKey: profileKey("groq", model),
      providerId: "groq",
      model,
      limits: JSON.stringify({ tpm: { limit: tpm, hits: 3, source: "headers", updatedAt: Date.now() } }),
      updatedAt: Date.now(),
    },
  ])
}

describe("Д38: запрос больше токенового окна — ждать бессмысленно", () => {
  it("узкий tpm=8000 против запроса ~18000: ожидание НЕ назначается", () => {
    const r = new PoolRotator()
    const p = makeProvider([NARROW])
    seedTpm(r, NARROW, 8_000)
    const cands = candidatesOf(p)
    const o = opts({ neededPromptTokens: 18_000 })

    // Раньше здесь возвращался момент «через ~60 с» (обнуление минуты), из-за чего
    // лестница Н4 крутила hold_wait бесконечно. Ждать нечего: null.
    expect(r.earliestAvailability(cands, o, Date.now())).toBeNull()
    expect(r.hasFittingBudget(cands, o)).toBe(false)
    // Контекст при этом ВМЕЩАЕТ запрос — именно поэтому старая проверка молчала.
    expect(r.hasFitting(cands, o.neededPromptTokens)).toBe(true)
  })

  it("рядом широкий tpm=70000: пул пригоден, задача не должна падать", () => {
    const r = new PoolRotator()
    const p = makeProvider([NARROW, WIDE])
    seedTpm(r, NARROW, 8_000)
    seedTpm(r, WIDE, 70_000)
    const cands = candidatesOf(p)
    const o = opts({ neededPromptTokens: 18_000 })

    expect(r.hasFittingBudget(cands, o)).toBe(true)
    // Ожидание считается по ВЛЕЗАЮЩЕМУ эндпоинту, а не по заведомо узкому.
    expect(r.earliestAvailability(cands, o, Date.now())).not.toBeNull()
  })

  it("обычный случай не сломан: запрос влезает в узкий лимит", () => {
    const r = new PoolRotator()
    const p = makeProvider([NARROW])
    seedTpm(r, NARROW, 8_000)
    const cands = candidatesOf(p)
    const o = opts({ neededPromptTokens: 1_000 })

    expect(r.hasFittingBudget(cands, o)).toBe(true)
    expect(r.earliestAvailability(cands, o, Date.now())).not.toBeNull()
  })

  it("лимиты ещё не выучены: запрет не выдумываем", () => {
    const r = new PoolRotator()
    const p = makeProvider([NARROW])
    const cands = candidatesOf(p)
    const o = opts({ neededPromptTokens: 18_000 })

    // Пустой профиль — не повод отсекать живой эндпоинт: на старте, до первого
    // замера лимитов, иначе весь пул выглядел бы непригодным.
    expect(r.hasFittingBudget(cands, o)).toBe(true)
  })
})
})

describe("hold-wait-caps", () => {
/**
 * Пороги ожидания задачи: приложение не должно висеть дольше минуты за один шаг.
 *
 * Зачем этот файл. Значения порогов раньше не были закреплены ничем: проверка
 * мутацией показала, что раздутие обоих порогов до ЧАСА не ловил ни один тест
 * из 753 — то есть приложение могло молча вернуться к многоминутному ожиданию,
 * и прогон остался бы зелёным. Здесь закрепляются и сами значения, и — что
 * важнее — соотношение между ними.
 *
 * Почему соотношение важно. Пороги считаются так (service.ts, holdWaitRequeue):
 *     totalCap = Math.max(maxWaitMs, DEFAULT_MAX_HOLD_WAIT_TOTAL_MS)
 * Если суммарный порог равен шагу, задача всегда упирается в предел ОДНОГО шага
 * и до проверки суммы дело не доходит никогда — второй порог становится мёртвым
 * кодом. Именно это и произошло, когда оба значения выставили в 60 с.
 */

describe("пороги ожидания задачи", () => {
  it("один шаг ожидания не длиннее минуты", () => {
    // Требование заказчика: держать задачу дольше минуты бессмысленно, лучше
    // сразу вернуть отказ с причиной и сроком сброса.
    expect(DEFAULT_MAX_HOLD_WAIT_MS).toBeLessThanOrEqual(60_000)
    // Ноль/отрицательное значение отключило бы ожидание вовсе: короткие паузы
    // на минутных лимитах (tpm) перестали бы переживаться, и часть задач падала
    // бы там, где раньше спокойно выполнялась.
    expect(DEFAULT_MAX_HOLD_WAIT_MS).toBeGreaterThan(0)
  })

  it("суммарный порог строго больше шага, иначе он мёртвый код", () => {
    // totalCap = max(шаг, суммарный). При равенстве задача упирается в шаг, и
    // проверка суммы не срабатывает никогда.
    expect(DEFAULT_MAX_HOLD_WAIT_TOTAL_MS).toBeGreaterThan(DEFAULT_MAX_HOLD_WAIT_MS)
  })

  it("суммарное ожидание не больше двух шагов", () => {
    // Смысл пары порогов: допускается не больше двух шагов ожидания, после чего
    // задача завершается отказом. Зазор в 5 с — на накладные расходы.
    expect(DEFAULT_MAX_HOLD_WAIT_TOTAL_MS).toBeLessThanOrEqual(DEFAULT_MAX_HOLD_WAIT_MS * 2 + 5_000)
  })
})
})
