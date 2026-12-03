import { describe, expect, it } from "vitest"

import { PoolRotator, endpointStateKey } from "../lib/mcp-hub/delegate/rotation"
import type { PoolSelectOptions, ResolvedEndpoint } from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderKey, ProviderModel } from "../lib/mcp-hub/delegate/types"

/**
 * Д75: бронь под ответ считается от ОСТАТКА окна, а не от полного лимита.
 *
 * Третий пробел того же класса, что Д30/Д38/Д45/Д74. Блокирующая проверка
 * (`predictiveBlockedDims`) сравнивает `used + estimate` с `lim × safety`, а
 * бронь (`effectiveMaxOutFor`) считала остаток от ПОЛНОГО лимита, не вычитая
 * `used`. Следствие: у почти исчерпанной размерности сумма `used + промпт +
 * бронь` заведомо перебирала порог, и остаток окна не использовался вовсе —
 * эндпоинт удерживался до сброса окна, хотя короткая задача в остаток влезала.
 *
 * Живой случай (замер 5 авг. 2026, groq): llama-3.3-70b-versatile при
 * tokens-day 90548/100000 получила удержание ~8.8 ч на всех 5 оставшихся
 * задачах замера, хотя оставшихся ~4.4к токенов хватало на короткую задачу.
 *
 * Отличие от Д74 принципиально: там условие было ложно ДАЖЕ на пустом окне
 * (вечная блокировка, дефект), здесь удержание само по себе законно — окно
 * действительно почти выбрано. Дефект в том, что законный ОСТАТОК не тратится.
 *
 * Позитивный контроль (обязан РОНЯТЬ тесты): убрать `- used` из формулы room
 * в effectiveMaxOutFor → падают кейсы 1 и 2.
 */

const OPTS = { strategy: "adaptive-speed", exploreRatio: 0.15, warmupSuccesses: 3, sticky: false } as PoolSelectOptions

function ep(providerId: string, maxOut: number, declaredTpm?: number): ResolvedEndpoint {
  return {
    ref: { providerId, model: "m", keyId: "k" },
    provider: { id: providerId } as LLMProvider,
    model: {
      id: "m",
      enabled: true,
      ...(declaredTpm ? { declaredLimits: { tpm: declaredTpm } } : {}),
    } as ProviderModel,
    key: { id: "k", enabled: true, apiKeyEnv: "" } as ProviderKey,
    stateKey: endpointStateKey(providerId, "m", "k"),
    contextTokens: 131_072,
    maxOutputTokens: maxOut,
  }
}

function warm(r: PoolRotator, list: ResolvedEndpoint[]) {
  for (const c of list) {
    for (let i = 0; i < 3; i++) {
      r.noteRequestStart(c.ref.providerId, c.ref.model, c.ref.keyId)
      r.recordSuccess(c.ref.providerId, c.ref.model, c.ref.keyId, { latencyMs: 100, genMs: 500, outputTokens: 10 })
      r.noteRequestEnd(c.ref.providerId, c.ref.model, c.ref.keyId)
    }
  }
}

describe("Д75: бронь вычитает уже израсходованное", () => {
  it("кейс 1: почти выбранный tpm — бронь сжимается до остатка, а не считается от полного лимита", () => {
    const r = new PoolRotator()
    const list = [ep("groq", 32_768, 12_000)]
    warm(r, list)
    r.seedDeclaredFor(list[0])

    // Полное окно: бронь считается от всего лимита.
    const onEmpty = r.effectiveMaxOutFor("groq", "m", 32_768, 500, 131_072, "k")

    // Выедаем 11 000 из 12 000 tpm — в минуте остаётся ~1000.
    r.noteUsage("groq", "m", "k", 11_000)
    const onFull = r.effectiveMaxOutFor("groq", "m", 32_768, 500, 131_072, "k")

    // Суть Д75: бронь ОБЯЗАНА сжаться, увидев расход. До правки обе величины
    // были равны — функция расхода не видела вовсе.
    expect(onFull).toBeLessThan(onEmpty)
  })

  it("кейс 2: остаток окна РАСХОДУЕТСЯ — эндпоинт с почти выбранным суточным лимитом не удерживается зря", () => {
    const r = new PoolRotator()
    // БЕЗ объявленного tpm: иначе 90 548 расхода упёрлись бы в минутный лимит
    // 12 000, и отказ был бы ЗАКОННЫМ — проверка перестала бы измерять Д75.
    const list = [ep("groq", 32_768)]
    warm(r, list)
    // Профиль с суточным лимитом (живой случай — tokens-day, не tpm).
    r.applyRateLimitHeaders("groq", "m", "k", { "tokens-day": { limit: 100_000 } })

    // Воспроизводим замер: 90 548 из 100 000 суточных израсходовано.
    r.noteUsage("groq", "m", "k", 90_548)

    // Короткая задача (промпт 500) в остаток ~4.4к влезает. До правки бронь
    // считалась от полного лимита, сумма перебирала порог, и select отдавал
    // null с удержанием до суточного сброса (~8.8 ч в замере).
    expect(r.select("pool", list, { ...OPTS, neededPromptTokens: 500 })).not.toBeNull()
  })

  it("кейс 3: без keyId поведение не меняется — вычитать нечего, а выдумывать расход нельзя", () => {
    const r = new PoolRotator()
    const list = [ep("groq", 32_768, 12_000)]
    warm(r, list)
    r.seedDeclaredFor(list[0])
    r.noteUsage("groq", "m", "k", 11_000)

    // Вызов вне контекста ключа (ключ неизвестен): расход не приписываем.
    const noKey = r.effectiveMaxOutFor("groq", "m", 32_768, 500, 131_072)
    const withKey = r.effectiveMaxOutFor("groq", "m", 32_768, 500, 131_072, "k")
    expect(noKey).toBeGreaterThan(withKey)
  })

  it("кейс 4: исчерпанное окно НЕ маскируется — бронь падает до пола, отказ остаётся честным", () => {
    const r = new PoolRotator()
    const list = [ep("groq", 32_768, 12_000)]
    warm(r, list)
    r.seedDeclaredFor(list[0])

    // Выедаем окно целиком: остатка нет.
    r.noteUsage("groq", "m", "k", 12_000)
    const out = r.effectiveMaxOutFor("groq", "m", 32_768, 500, 131_072, "k")

    // Бронь не уходит в ноль/минус (пол OUT_RESERVE_FLOOR), но и не растёт:
    // отказать обязан fitsBudget, а не отрицательная бронь.
    expect(out).toBeGreaterThan(0)
    expect(out).toBeLessThanOrEqual(512)
  })
})
