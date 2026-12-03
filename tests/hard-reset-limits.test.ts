import { describe, it, expect, afterEach, vi } from "vitest"
import { PoolRotator } from "../lib/mcp-hub/delegate/rotation"
import type { QuotaDimension } from "../lib/mcp-hub/delegate/types"

const NOON = new Date("2026-02-04T12:00:00Z").getTime()

afterEach(() => {
  vi.useRealTimers()
})

/** Прогоняет n завершённых запросов, чтобы consumptionOf > 0 и 429 обучил лимит. */
function drive(r: PoolRotator, pid: string, model: string, keyId: string, n: number): void {
  for (let i = 0; i < n; i++) {
    r.noteRequestStart(pid, model, keyId, NOON)
    r.noteRequestEnd(pid, model, keyId)
  }
}

/** Возвращает размерности профиля с указанным источником. */
function dimsWithSource(r: PoolRotator, pid: string, model: string, src: string): QuotaDimension[] {
  const snap = r.profileSnapshot(pid, model)
  if (!snap) return []
  return (Object.keys(snap.limits) as QuotaDimension[]).filter((d) => snap.limits[d]?.source === src)
}

describe("HARD RESET / fillOnly: изученные (429) приоритетны и сбрасываются отдельно", () => {
  it("fillOnly НЕ перетирает уже выученный из 429 лимит", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    // Засеваем эмпирический 429: гоним запросы, ловим квоту суточного окна.
    drive(r, "p", "m", "k1", 5)
    r.recordFailure("p", "m", "k1", "quota", "requests per day limit reached")

    const learned = dimsWithSource(r, "p", "m", "429")
    expect(learned.length).toBeGreaterThan(0)
    const dim = learned[0]
    const before = r.profileSnapshot("p", "m")!.limits[dim]!

    // Путь кнопки «Обновить лимиты»: header-проба с fillOnly НЕ должна тронуть 429.
    r.applyRateLimitHeaders("p", "m", "k1", { [dim]: { limit: 99_999 } }, NOON, { fillOnly: true })

    const after = r.profileSnapshot("p", "m")!.limits[dim]!
    expect(after.source).toBe("429")
    expect(after.limit).toBe(before.limit)
  })

  it("fillOnly ЗАПОЛНЯЕТ пустую размерность (заголовочным значением)", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    r.applyRateLimitHeaders("p", "m", "k1", { tpm: { limit: 500 } }, NOON, { fillOnly: true })
    const snap = r.profileSnapshot("p", "m")!
    expect(snap.limits.tpm?.limit).toBe(500)
    expect(snap.limits.tpm?.source).toBe("headers")
  })

  it("живой трафик (без fillOnly) по-прежнему вправе перетереть 429 заголовком", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    drive(r, "p", "m", "k1", 5)
    r.recordFailure("p", "m", "k1", "quota", "requests per day limit reached")
    const dim = dimsWithSource(r, "p", "m", "429")[0]

    // Обычный ответ трафика: авторитетный заголовок замещает эмпирический 429.
    r.applyRateLimitHeaders("p", "m", "k1", { [dim]: { limit: 42 } }, NOON)
    const after = r.profileSnapshot("p", "m")!.limits[dim]!
    expect(after.source).toBe("headers")
    expect(after.limit).toBe(42)
  })

  it("resetLearnedLimits стирает ТОЛЬКО 429, а заголовочные сохраняет", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    // 429-размерность.
    drive(r, "p", "m", "k1", 5)
    r.recordFailure("p", "m", "k1", "quota", "requests per day limit reached")
    const learnedDim = dimsWithSource(r, "p", "m", "429")[0]
    // Заголовочная размерность (другая) — авторитетная, сбросу не подлежит.
    r.applyRateLimitHeaders("p", "m", "k1", { tpm: { limit: 500 } }, NOON)

    const removed = r.resetLearnedLimits("p")
    expect(removed.some((x) => x.dimension === learnedDim)).toBe(true)

    const snap = r.profileSnapshot("p", "m")!
    expect(snap.limits[learnedDim]).toBeUndefined()
    expect(snap.limits.tpm?.source).toBe("headers")
    expect(snap.limits.tpm?.limit).toBe(500)
  })

  it("resetLearnedLimits ограничен своим провайдером", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOON)
    const r = new PoolRotator()
    drive(r, "p1", "m", "k1", 5)
    r.recordFailure("p1", "m", "k1", "quota", "requests per day limit reached")
    drive(r, "p2", "m", "k1", 5)
    r.recordFailure("p2", "m", "k1", "quota", "requests per day limit reached")
    const p2dim = dimsWithSource(r, "p2", "m", "429")[0]

    r.resetLearnedLimits("p1")

    // p2 не тронут.
    expect(r.profileSnapshot("p2", "m")!.limits[p2dim]?.source).toBe("429")
  })
})
