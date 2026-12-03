import { describe, expect, it } from "vitest"

import { PoolRotator, endpointStateKey } from "../lib/mcp-hub/delegate/rotation"
import type { PoolSelectOptions, ResolvedEndpoint } from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderKey, ProviderModel } from "../lib/mcp-hub/delegate/types"

/**
 * Д52: резерв вывода против КОНТЕКСТНОГО окна (продолжение Д45, где резерв
 * урезался только по выученному tpm).
 *
 * Повод — расхождения реестра и карточек build.nvidia.com. У части моделей в
 * снимке models.dev output == context: nemotron-3-super-120b-a12b 262144/262144,
 * nvidia-nemotron-nano-9b-v2 и groq/llama-3.1-8b-instant 131072/131072, а
 * nemotron-nano-12b-v2-vl вовсе имел 128000/128000 при том, что карточка говорит
 * «Input + Output Token: 128K» — то есть 128K это СУММА, а не выход.
 *
 * Замер ДО правки (tests/probe-out-equals-ctx, ctx=out=131072, промпт 1000):
 *   select → НЕТ, hasFittingBudget → false.
 * У nvidia токеновых лимитов нет, поэтому урезание Д45 не срабатывало вовсе:
 * `if (!limits) return out` возвращал полный потолок, и fits считал
 * 1000 + 131072 + 512 > floor(131072 × 0.95) — эндпоинт был исключён из пула
 * НАВСЕГДА для любого непустого промпта (класс Д30/Д38/Д45).
 *
 * Позитивный контроль (обязан РОНЯТЬ тесты): снятие блока `if (typeof
 * contextTokens === "number" …)` в effectiveMaxOutFor → падают кейсы 1 и 2.
 * Проверено: 2 падения. Кейс 3 при этом остаётся зелёным — он и должен, он про
 * то, что переполнение по-прежнему отсекается.
 */

const OPTS = { strategy: "adaptive-speed", exploreRatio: 0.15, warmupSuccesses: 3, sticky: false } as PoolSelectOptions

function ep(ctx: number, maxOut: number): ResolvedEndpoint {
  return {
    ref: { providerId: "nvidia", model: "m", keyId: "k" },
    provider: { id: "nvidia" } as LLMProvider,
    model: { id: "m", enabled: true } as ProviderModel,
    key: { id: "k", enabled: true, apiKeyEnv: "" } as ProviderKey,
    stateKey: endpointStateKey("nvidia", "m", "k"),
    contextTokens: ctx,
    maxOutputTokens: maxOut,
  }
}

/** Без состояния эндпоинта usabilityOf пропускает все барьеры (урок Д45). */
function warm(r: PoolRotator, list: ResolvedEndpoint[]) {
  for (const c of list) {
    for (let i = 0; i < 3; i++) {
      r.noteRequestStart(c.ref.providerId, c.ref.model, c.ref.keyId)
      r.recordSuccess(c.ref.providerId, c.ref.model, c.ref.keyId, { latencyMs: 100, genMs: 500, outputTokens: 10 })
      r.noteRequestEnd(c.ref.providerId, c.ref.model, c.ref.keyId)
    }
  }
}

describe("Д52: output == context больше не выкидывает эндпоинт из пула", () => {
  it("кейс 1: ctx=out=131072 при промпте 1000 — эндпоинт ОСТАЁТСЯ в пуле", () => {
    const r = new PoolRotator()
    const list = [ep(131_072, 131_072)]
    warm(r, list)
    expect(r.hasFittingBudget(list, { ...OPTS, neededPromptTokens: 1_000 })).toBe(true)
    expect(r.select("pool", list, { ...OPTS, neededPromptTokens: 1_000 })).not.toBeNull()
  })

  it("кейс 2: резерв урезан по остатку окна, а не по паспортному потолку", () => {
    const r = new PoolRotator()
    const c = ep(131_072, 131_072)
    warm(r, [c])
    const out = r.effectiveMaxOut(c, 1_000)
    // No unmeasured 5% margin or fixed 512-token overhead (§0).
    expect(out).toBe(131_072 - 1_000)
    expect(out).toBeLessThan(c.maxOutputTokens)
  })

  it("кейс 3: переполнение контекста НЕ замаскировано — промпт больше окна отсекается", () => {
    const r = new PoolRotator()
    const list = [ep(131_072, 131_072)]
    warm(r, list)
    // Промпт заведомо не влезает: резерв уходит на пол OUT_RESERVE_FLOOR, и
    // fits отказывает по prompt + 256 + 512 > floor(ctx × 0.95).
    expect(r.hasFittingBudget(list, { ...OPTS, neededPromptTokens: 131_073 })).toBe(false)
    expect(r.select("pool", list, { ...OPTS, neededPromptTokens: 131_073 })).toBeNull()
  })

  it("кейс 4: потолок ниже остатка окна не раздувается вверх", () => {
    const r = new PoolRotator()
    const c = ep(131_072, 16_384)
    warm(r, [c])
    expect(r.effectiveMaxOut(c, 1_000)).toBe(16_384)
  })
})
