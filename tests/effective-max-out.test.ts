import { describe, expect, it } from "vitest"

import { PoolRotator, endpointStateKey } from "../lib/mcp-hub/delegate/rotation"
import type { PoolSelectOptions, ResolvedEndpoint } from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderKey, ProviderModel } from "../lib/mcp-hub/delegate/types"
import { parseQuotaErrorBody } from "../lib/mcp-hub/delegate/llm-client"

/**
 * Д45: паспортный потолок вывода против выученных токеновых лимитов ключа.
 *
 * Контекст: после обновления конфига по реестру models.dev потолки выросли в
 * 2–96 раз (напр. gpt-oss-120b: 4096 → 65536). До Д45 резерв в fitsBudget был
 * равен потолку, и эндпоинт с выученным tpm=8000 выпадал из пула ЦЕЛИКОМ для
 * ЛЮБЫХ задач (класс Д30/Д38) — замер: «maxOut=65536 против tpm=8000 → выбор
 * НЕТ, пригодность rate». Д45 урезает резерв на каждом выборе от ЖИВОГО
 * профиля, поэтому: 1) обновление профиля подхватывается само, 2) в конфиг
 * ничего не пишется, 3) у эндпоинта БЕЗ токеновых лимитов (nvidia не отдаёт
 * tpm) потолок не трогается вовсе.
 *
 * Позитивный контроль (обязан РОНЯТЬ тесты):
 *   А. замена тела effectiveMaxOutFor на `return ceiling` (снятие урезания)
 *      → падают кейсы 1, 2 и 4;
 *   Б. замена `if (!limits) return out` на безусловное урезание
 *      → падает кейс 3 («nvidia без tpm»).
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
    contextTokens: 1_048_576,
    maxOutputTokens: maxOut,
  }
}

/** Создаёт состояние эндпоинта: без него usabilityOf пропускает все барьеры. */
function warm(r: PoolRotator, list: ResolvedEndpoint[]) {
  for (const c of list) {
    for (let i = 0; i < 3; i++) {
      r.noteRequestStart(c.ref.providerId, c.ref.model, c.ref.keyId)
      r.recordSuccess(c.ref.providerId, c.ref.model, c.ref.keyId, { latencyMs: 100, genMs: 500, outputTokens: 10 })
      r.noteRequestEnd(c.ref.providerId, c.ref.model, c.ref.keyId)
    }
  }
}

describe("Д45: effectiveMaxOut — потолок из реестра не выкидывает эндпоинт из пула", () => {
  it("кейс 1: потолок 65536 при объявленном tpm=8000 — эндпоинт ОСТАЁТСЯ в пуле", () => {
    const r = new PoolRotator()
    const list = [ep("groq", 65_536, 8_000)]
    warm(r, list)
    // До Д45 здесь был null: needed = промпт + 65536 > tpm=8000 на КАЖДОМ
    // выборе, независимо от того, сколько осталось в текущей минуте.
    expect(r.select("pool", list, { ...OPTS, neededPromptTokens: 1_000 })).not.toBeNull()
  })

  it("кейс 2: отправляемый потолок урезан по tpm с полом OUT_RESERVE_FLOOR", () => {
    const r = new PoolRotator()
    const list = [ep("groq", 65_536, 8_000)]
    warm(r, list)
    // select засевает объявленные лимиты в профиль (seedDeclaredLimits).
    r.select("pool", list, { ...OPTS, neededPromptTokens: 1_000 })
    const out = r.effectiveMaxOutFor("groq", "m", 65_536, 1_000)
    expect(out).toBeLessThan(8_000)
    expect(out).toBeGreaterThanOrEqual(256)
  })

  it("кейс 3: nvidia БЕЗ tpm — потолок возвращается нетронутым (урезать нечем и нельзя)", () => {
    const r = new PoolRotator()
    const list = [ep("nvidia", 393_216)]
    warm(r, list)
    r.select("pool", list, { ...OPTS, neededPromptTokens: 20_000 })
    expect(r.effectiveMaxOutFor("nvidia", "m", 393_216, 20_000)).toBe(393_216)
    expect(r.select("pool", list, { ...OPTS, neededPromptTokens: 20_000 })).not.toBeNull()
  })

  it("кейс 4: живой профиль главнее конфига — tpm, выученный из 429, урезает сам", () => {
    const r = new PoolRotator()
    // Накапливаем токеновый расход минуты, чтобы 429 было из чего выучить лимит.
    // Токены окон учитываются через noteUsage (Н2), а не через recordSuccess.
    for (let i = 0; i < 10; i++) {
      r.noteRequestStart("nvidia", "m", "k")
      r.noteUsage("nvidia", "m", "k", 800)
      r.recordSuccess("nvidia", "m", "k", { latencyMs: 100, genMs: 500, outputTokens: 800 })
      r.noteRequestEnd("nvidia", "m", "k")
    }
    expect(r.effectiveMaxOutFor("nvidia", "m", 393_216)).toBe(393_216)
    // Ключ упёрся в минутный токеновый лимит, о котором конфиг не знал.
    r.recordFailure("nvidia", "m", "k", "quota", "tokens per minute (TPM): limit exceeded", null)
    // Выученный лимит немедленно урезает потолок — без правки конфига.
    expect(r.effectiveMaxOutFor("nvidia", "m", 393_216)).toBeLessThan(393_216)
  })

  it("кейс 5: урезание не фиксируется — свежий профиль возвращает полный потолок", () => {
    // Считается на каждом вызове от живого профиля: у нового ротатора (или
    // после самоизлечения профиля) урезания нет, конфиг никто не правил.
    const r = new PoolRotator()
    warm(r, [ep("nvidia", 393_216)])
    expect(r.effectiveMaxOutFor("nvidia", "m", 393_216)).toBe(393_216)
  })
})

/**
 * Д58/ДЕ25: groq отдаёт TPM (6000) ниже своего потолка вывода (8192), поэтому
 * резерв вывода надо урезать — иначе запрос ловит 413 «Requested 8645 > Limit
 * 6000». РАНЬШЕ это требовало ручного declaredLimits.tpm в конфиге, и статический
 * инвариант жёстко его требовал. Теперь рантайм самолечится: groq-413 парсится
 * (parseQuotaErrorBody), TPM выучивается как авторитетный (наравне с заголовками),
 * персистится и урезает СЛЕДУЮЩИЙ запрос. Declared TPM стал оптимизацией холодного
 * старта (убрать один первый 413), а не требованием корректности — поэтому
 * жёсткий конфиг-инвариант снят и заменён поведенческой проверкой самолечения.
 */
describe("Д58: groq объявляет TPM — иначе первый запрос обречён на 413", () => {
  const groq = { models: [{ id: "llama-3.1-8b-instant", maxOutputTokens: 8192, declaredLimits: { tpm: 6000 } }] }

  it("холодный старт без declared TPM самолечится: 413 «Limit 6000» выучивается и урезает вывод", () => {
    // groq называет лимит прямо в тексте 413 — парсим как СЕРВЕРНЫЙ сигнал (не конфиг).
    const body = JSON.stringify({
      error: { message: "Request too large ... on tokens per minute (TPM): Limit 6000, Requested 8645" },
    })
    const { limits } = parseQuotaErrorBody(body)
    expect(limits.tpm?.limit).toBe(6000)

    // Скармливаем выученный серверный TPM в ротатор БЕЗ какого-либо declared в конфиге.
    const r = new PoolRotator()
    warm(r, [ep("groq", 8_192)])
    r.applyRateLimitHeaders("groq", "m", "k", { tpm: { limit: limits.tpm!.limit } })

    // Резерв вывода урезан ниже выученного TPM — следующий запрос уже не обречён на 413.
    expect(r.effectiveMaxOutFor("groq", "m", 8_192)).toBeLessThan(6_000)
  })

  it("объявленный tpm ниже потолка вывода — то есть урезание реально нужно", () => {
    const m = groq.models.find((x: { id: string }) => x.id === "llama-3.1-8b-instant")
    expect(m).toBeDefined()
    expect(m!.declaredLimits.tpm).toBeLessThan(m!.maxOutputTokens)
  })

  it("засев declaredLimits урезает потолок ниже tpm", () => {
    const r = new PoolRotator()
    const c = ep("groq", 8_192, 6_000)
    r.seedDeclaredFor(c)
    expect(r.effectiveMaxOutFor("groq", "m", 8_192)).toBeLessThan(6_000)
  })
})
