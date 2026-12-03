/**
 * Д78 — суточный бан «мёртвого» эндпоинта.
 *
 * Правило (решения заказчика):
 *  - Бан НЕ по одной задаче, а после DEAD_BAN_STRIKES (=3) подтверждений смерти:
 *    подряд идущих открытий breaker ЖЁСТКИМ сбоем (health "error") без единого
 *    успеха между ними.
 *  - Засчитываются только жёсткие сбои эндпоинта (5xx/сеть/таймаут). Квотные
 *    429 (health "quota"/"rate-limited") страйк НЕ дают — это лимит, не смерть.
 *  - Забаненный эндпоинт исключён из выбора БЕЗ half-open проб (жёсткий бан),
 *    задача его не ждёт (earliestAvailability → далеко), причина видна клиенту
 *    (usabilityOf → "banned").
 *  - Успех снимает страйки и бан. Бан живёт ровно сутки.
 *
 * Открытие breaker считается «подтверждением» только на переходе в open из
 * не-open, поэтому между страйками нужно дать breaker перейти в half-open
 * (истечение PAIR_BREAKER_COOLDOWN_MS = 60с) — отсюда управление временем.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import {
  PoolRotator,
  endpointStateKey,
  type PoolSelectOptions,
  type ResolvedEndpoint,
} from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderKey, ProviderModel } from "../lib/mcp-hub/delegate/types"

const COOLDOWN_MS = 60_000
const DAY_MS = 24 * 60 * 60 * 1000

function ep(providerId: string, model: string, keyId: string): ResolvedEndpoint {
  return {
    ref: { providerId, model, keyId },
    provider: { id: providerId } as LLMProvider,
    model: { id: model, enabled: true } as ProviderModel,
    key: { id: keyId, enabled: true, apiKeyEnv: "" } as ProviderKey,
    stateKey: endpointStateKey(providerId, model, keyId),
    contextTokens: 200_000,
    maxOutputTokens: 1_000,
  }
}

function opts(partial: Partial<PoolSelectOptions> = {}): PoolSelectOptions {
  return { strategy: "adaptive-speed", exploreRatio: 0.15, warmupSuccesses: 3, ...partial }
}

/** Три подряд жёстких сбоя = первое открытие breaker (strike 1). */
function openBreakerByErrors(r: PoolRotator, p: string, m: string, k: string): void {
  r.recordFailure(p, m, k, "error", "5xx")
  r.recordFailure(p, m, k, "error", "5xx")
  r.recordFailure(p, m, k, "error", "5xx")
}

/** Дать breaker перейти в half-open и переоткрыть его одним жёстким сбоем. */
function reopenAfterCooldown(r: PoolRotator, p: string, m: string, k: string, now: () => number, set: (t: number) => void): void {
  set(now() + COOLDOWN_MS + 1_000)
  r.recordFailure(p, m, k, "error", "5xx")
}

let t = 0
beforeEach(() => {
  t = 1_000_000_000_000
  vi.useFakeTimers()
  vi.setSystemTime(t)
})
afterEach(() => {
  vi.useRealTimers()
})

const now = () => t
const set = (v: number) => {
  t = v
  vi.setSystemTime(t)
}

describe("Д78 — бан мёртвого эндпоинта после N подтверждений", () => {
  it("три открытия breaker жёсткими сбоями подряд → эндпоинт забанен на сутки", () => {
    const r = new PoolRotator()
    const p = "nvidia"
    const m = "deepseek-v4-pro"
    const k = "k1"
    const sk = endpointStateKey(p, m, k)
    const cands = [ep(p, m, k)]

    // Strike 1.
    openBreakerByErrors(r, p, m, k)
    expect(r.usabilityOf(cands, sk, opts())).toBe("breaker")

    // Strike 2 и 3 — с переходом через half-open.
    reopenAfterCooldown(r, p, m, k, now, set)
    reopenAfterCooldown(r, p, m, k, now, set)

    // После третьего подтверждения — бан, а не просто breaker.
    expect(r.usabilityOf(cands, sk, opts())).toBe("banned")
    const snap = r.snapshot(p, m, k)
    expect(snap?.bannedUntil).toBeGreaterThan(now())
    expect(snap?.bannedUntil).toBeLessThanOrEqual(now() + DAY_MS + COOLDOWN_MS)
  })

  it("задача НЕ ждёт забаненный эндпоинт: earliestAvailability далеко в будущем", () => {
    const r = new PoolRotator()
    const p = "nvidia"
    const m = "llama-3.2-90b-vision"
    const k = "k1"
    const cands = [ep(p, m, k)]

    openBreakerByErrors(r, p, m, k)
    reopenAfterCooldown(r, p, m, k, now, set)
    reopenAfterCooldown(r, p, m, k, now, set)

    const at = r.earliestAvailability(cands, opts(), now())
    // Освободится только по истечении суточного бана, а не «почти сейчас».
    expect(at).not.toBeNull()
    expect(at! - now()).toBeGreaterThan(DAY_MS - COOLDOWN_MS)
  })

  it("квотные 429 не дают страйков → бана нет даже после многих", () => {
    const r = new PoolRotator()
    const p = "groq"
    const m = "llama-3.3-70b-versatile"
    const k = "k1"
    const sk = endpointStateKey(p, m, k)
    const cands = [ep(p, m, k)]

    for (let i = 0; i < 10; i++) {
      r.recordFailure(p, m, k, "quota", "rpd")
      set(now() + COOLDOWN_MS + 1_000)
    }
    const u = r.usabilityOf(cands, sk, opts())
    expect(u).not.toBe("banned")
    expect(r.snapshot(p, m, k)?.bannedUntil ?? 0).toBe(0)
  })

  it("успех между открытиями сбрасывает подтверждения смерти → бана нет", () => {
    const r = new PoolRotator()
    const p = "nvidia"
    const m = "flaky"
    const k = "k1"
    const sk = endpointStateKey(p, m, k)
    const cands = [ep(p, m, k)]

    // Два открытия…
    openBreakerByErrors(r, p, m, k)
    reopenAfterCooldown(r, p, m, k, now, set)
    // …затем живой ответ обнуляет счётчик.
    r.recordSuccess(p, m, k, { latencyMs: 100, genMs: 1_000, outputTokens: 50 })
    expect(r.snapshot(p, m, k)?.bannedUntil ?? 0).toBe(0)

    // Ещё два открытия — по-прежнему только 2 подряд, бана нет.
    openBreakerByErrors(r, p, m, k)
    reopenAfterCooldown(r, p, m, k, now, set)
    expect(r.usabilityOf(cands, sk, opts())).not.toBe("banned")
  })

  it("истёкший бан снимается: после суток эндпоинт снова пробуется", () => {
    const r = new PoolRotator()
    const p = "nvidia"
    const m = "resurrected"
    const k = "k1"

    openBreakerByErrors(r, p, m, k)
    reopenAfterCooldown(r, p, m, k, now, set)
    reopenAfterCooldown(r, p, m, k, now, set)
    expect(r.snapshot(p, m, k)?.bannedUntil).toBeGreaterThan(now())

    // Перематываем за сутки — успех снимает истёкший бан и обнуляет страйки.
    set(now() + DAY_MS + 1_000)
    r.recordSuccess(p, m, k, { latencyMs: 100, genMs: 1_000, outputTokens: 50 })
    const snap = r.snapshot(p, m, k)
    expect(snap?.bannedUntil ?? 0).toBe(0)
  })
})
