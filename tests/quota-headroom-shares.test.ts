/**
 * Запас квоты в распределении трафика (`quotaHeadroom` §2.2 + пейсер Н9) — замер
 * ИТОГОВЫХ долей на живом PoolRotator.
 *
 * Почему тест понадобился: до него `quotaHeadroom` и `steadyAllowance` не
 * встречались в tests/ ни разу (0 вхождений) — то есть ровно тот механизм,
 * который обещает «распределять нагрузку согласно лимитам», не был проверен
 * ничем. Механические тесты выбора смотрят единичные решения, а здесь важна
 * форма кривой «остаток квоты → доля трафика».
 *
 * Дыра дала два дефекта, оба замерены и закрыты:
 *  - ПЛАТО: кламп `QUOTA_HEADROOM_FLOOR = 0.3` создавал мёртвую зону — при
 *    остатке 10% нагрузка была РОВНО той же, что при 30% (19.3% против 19.3%).
 *    Пул продолжал долбить почти исчерпанный ключ. Пол снижен до 0.02.
 *  - Д40 (перекос): `restAll = ranked.slice(1)` исключал из explore только
 *    лидера, а не всю exploit-группу, поэтому весь explore доставался второму.
 *    Два РАВНЫХ эндпоинта делили трафик 42.5/57.5 вместо 50/50.
 *
 * Детерминизм — ДВА источника, оба обязательны:
 *   1. Math.random → mulberry32 с фиксированным seed;
 *   2. ЧАСЫ ЗАМОРОЖЕНЫ (vi.setSystemTime). Без этого тест мигает: у двух равных
 *      эндпоинтов score различается лишь «свежестью» (now - lastUsedAt), и
 *      миллисекундное дрожание при засеве переворачивает разбор ничьей. Замерено:
 *      подряд идущие прогоны на реальных часах давали 42.3%, 42.3%, 57.7%.
 *      Позиция внутри суток на доли НЕ влияет (проверено на 2/6/12/18/23 UTC) —
 *      исходная гипотеза «зависит от времени суток» замером опровергнута.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { PoolRotator, endpointStateKey, type PoolSelectOptions, type ResolvedEndpoint } from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderKey, ProviderModel } from "../lib/mcp-hub/delegate/types"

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

const OPTS = { strategy: "adaptive-speed", exploreRatio: 0.15, warmupSuccesses: 3, sticky: false } as PoolSelectOptions
const N = 20_000
const LIMIT = 1000

function warm(r: PoolRotator, list: ResolvedEndpoint[]): void {
  for (const e of list) {
    for (let w = 0; w < 3; w++) {
      r.recordSuccess(e.ref.providerId, "m", "k", { latencyMs: 200, genMs: 1_000, outputTokens: 1_000 })
    }
  }
}

/**
 * Доля трафика на A и число отказов выбора при заданном остатке суточной квоты A.
 * B всегда с полным остатком и той же скоростью — единственное различие между
 * эндпоинтами — остаток квоты.
 */
function shareOfA(remainingA: number, seed = 999): { a: number; b: number; nulls: number } {
  Math.random = mulberry32(seed)
  const now = Date.now()
  const r = new PoolRotator()
  const list = [ep("A"), ep("B")]
  warm(r, list)
  r.applyRateLimitHeaders("A", "m", "k", { rpd: { limit: LIMIT, remaining: remainingA, resetMs: 3_600_000 } }, now)
  r.applyRateLimitHeaders("B", "m", "k", { rpd: { limit: LIMIT, remaining: LIMIT, resetMs: 3_600_000 } }, now)
  const hits = [0, 0]
  let nulls = 0
  for (let t = 0; t < N; t++) {
    const pick = r.select("pool", list, OPTS)
    if (!pick) {
      nulls++
      continue
    }
    hits[list.findIndex((c) => c.stateKey === pick.stateKey)]++
  }
  return { a: hits[0] / N, b: hits[1] / N, nulls }
}

describe("§2.2 запас квоты → доля трафика", () => {
  const realRandom = Math.random
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(Date.UTC(2026, 7, 1, 12, 0, 0)))
  })
  afterEach(() => {
    vi.useRealTimers()
    Math.random = realRandom
  })

  it("трафик монотонно уходит от истощающейся квоты во ВСЁМ диапазоне до резерва", () => {
    // Ключевая проверка против плато: КАЖДАЯ следующая ступень истощения даёт
    // строго меньше трафика. Раньше кривая замирала ниже 30% остатка.
    const steps = [1000, 700, 500, 300, 200, 100, 80, 60]
    const shares = steps.map((rem) => shareOfA(rem).a)
    for (let i = 1; i < shares.length; i++) {
      expect(shares[i]).toBeLessThan(shares[i - 1])
    }
  })

  it("бывшая мёртвая зона: 10% остатка получает заметно меньше, чем 30%", () => {
    const full = shareOfA(1000).a
    const at30 = shareOfA(300).a
    const at10 = shareOfA(100).a
    // Зубы кейса: сначала убеждаемся, что снижение вообще произошло — без этой
    // строки кейс проходит и при полностью отключённом quotaHeadroom (проверено
    // позитивным контролем), то есть не доказывает ничего.
    expect(at30).toBeLessThan(full - 0.05)
    // А затем — что реакция НЕ замерла: на старом поле 0.3 здесь было равенство.
    expect(at10).toBeLessThan(at30 * 0.75)
  })

  it("последние 5% квоты — намеренный резерв PREDICT_SAFETY_CALENDAR", () => {
    // Это НЕ дефект и не артефакт клампа: §3.3 сознательно не тратит хвост
    // календарного окна, чтобы не заработать 429. Эндпоинт исключается целиком.
    expect(shareOfA(50).a).toBe(0)
    expect(shareOfA(10).a).toBe(0)
    // Граница не «съедает» лишнего: сразу над резервом эндпоинт ещё работает.
    expect(shareOfA(60).a).toBeGreaterThan(0)
  })

  it("исключение одного не создаёт затыка: второй забирает весь трафик", () => {
    const { b, nulls } = shareOfA(10)
    expect(b).toBe(1)
    expect(nulls).toBe(0)
  })

  it("без выученного профиля запас квоты не участвует (headroom = 1)", () => {
    // nvidia/minimax/deepseek лимитов не объявляют и заголовков не присылают —
    // профиля нет, поэтому §2.2 на них не влияет вовсе, выбор ведёт только скорость.
    Math.random = mulberry32(4242)
    const r = new PoolRotator()
    const list = [ep("nvidia"), ep("minimax")]
    warm(r, list)
    expect(r.profileSnapshot("nvidia", "m")).toBeNull()
    let x = 0
    for (let t = 0; t < N; t++) if (r.select("pool", list, OPTS)!.stateKey === list[0].stateKey) x++
    expect(x / N).toBeGreaterThan(0.3)
    expect(x / N).toBeLessThan(0.7)
  })

  it("слепой провайдер самоизлечивается: после 429 он входит в распределение по лимитам", () => {
    // Замер закрывает оговорку «для трёх провайдеров из пяти распределения по
    // лимитам нет вообще». Оно и правда отсутствует, ПОКА нет профиля — но это
    // не тупик: первый же 429 создаёт выученный лимит, и с этого момента §2.2
    // начинает уводить от истощающегося ключа сам, без объявленных лимитов и
    // без заголовков.
    Math.random = mulberry32(31337)
    const r = new PoolRotator()
    const list = [ep("nvidia"), ep("minimax")]
    warm(r, list)

    // До 429 профиля нет — headroom не участвует.
    expect(r.profileSnapshot("nvidia", "m")).toBeNull()

    // Слепой провайдер упёрся в неизвестный суточный лимит.
    for (let i = 0; i < 40; i++) {
      r.noteRequestStart("nvidia", "m", "k")
      r.recordSuccess("nvidia", "m", "k", { latencyMs: 200, genMs: 1_000, outputTokens: 10 })
      r.noteRequestEnd("nvidia", "m", "k")
    }
    r.recordFailure("nvidia", "m", "k", "quota", "requests per day", null)

    // Лимит выучен из 429 — профиль появился.
    const prof = r.profileSnapshot("nvidia", "m")
    expect(prof).not.toBeNull()
    expect(prof!.limits.rpd?.source).toBe("429")

    // И теперь эндпоинт с выученным почти исчерпанным лимитом трафика не берёт,
    // хотя по скорости он равен соседу.
    let nvidia = 0
    let nulls = 0
    for (let t = 0; t < N; t++) {
      const pick = r.select("pool", list, OPTS)
      if (!pick) {
        nulls++
        continue
      }
      if (pick.stateKey === list[0].stateKey) nvidia++
    }
    expect(nvidia / N).toBeLessThan(0.1)
    expect(nulls).toBe(0)
  })

  it("на двух РАВНЫХ эндпоинтах трафик делится 50/50 (Д40)", () => {
    // После правки explore исключает всю exploit-группу, а не только лидера,
    // поэтому explore-доля больше не достаётся целиком проигравшему ничью.
    // Старое поведение (42.5%) порог 0.47 не проходит.
    for (const seed of [1, 2, 3, 7777, 12345]) {
      Math.random = mulberry32(seed)
      const r = new PoolRotator()
      const list = [ep("X"), ep("Y")]
      warm(r, list)
      let x = 0
      for (let t = 0; t < N; t++) if (r.select("pool", list, OPTS)!.stateKey === list[0].stateKey) x++
      expect(x / N).toBeGreaterThan(0.47)
      expect(x / N).toBeLessThan(0.53)
    }
  })
})
