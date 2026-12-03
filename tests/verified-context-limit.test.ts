/**
 * Д76: хаб ВЫУЧИВАЕТ реальный предел окна из тела 400 вместо повторения ошибки.
 *
 * Повод — nvidia/llama-3.1-nemotron-nano-vl-8b-v1. Снимок models.dev обещал
 * context 32768 / output 16384, живой эндпоинт держит 16384 суммарно. Зажим Д52
 * считает бронь на выход от ОБЪЯВЛЕННОГО окна, поэтому просил
 * min(16384, floor(32768 × 0.95) − 607 − 512) = 16384 — ровно всё реальное окно
 * целиком, и КАЖДЫЙ запрос падал ещё до генерации:
 *   HTTP 400 «maximum context length is 16384 tokens. However, you requested
 *   16991 tokens (607 in the messages, 16384 in the completion)»
 *
 * Замер ДО правки: лестница К2 лечила не ту болезнь — (а) сжимала историю, хотя
 * переполнял сам max_tokens, а не сообщения, и (б) уходила на СТРОГО бóльшее
 * окно, то есть в противоположную сторону. Провайдер всё это время называл
 * правду в теле ошибки, а хаб её выбрасывал: число не парсилось и никуда не
 * записывалось, так что следующая задача повторяла провал с нуля.
 *
 * Позитивный контроль (обязан РОНЯТЬ тесты):
 *  - снять блок `if (isPositiveInt(m.verifiedContextTokens))` в normalizeModels
 *    (providers-config.ts) → падают 3 кейса группы «зажим переживает реестр»;
 *  - заставить parseContextLimit всегда возвращать null → падают 3 кейса группы
 *    парсера.
 * Замерено: 3 и 3. Кейсы про мусор в поле, квотные тела и санитарные границы в
 * контроле ЗЕЛЁНЫЕ, и это правильно — они утверждают, что лишнего не делается,
 * а без правки лишнего и не делается вовсе.
 *
 * Третий контроль — снять зажим в clampOutputToWindow (`return out`): падают 5
 * кейсов. Это ВТОРАЯ половина дефекта, вскрытая живым замером уже ПОСЛЕ первой
 * починки: выученного окна недостаточно, пока паспортный выход равен всему окну.
 *
 * Живая проверка сквозного лечения (без ручного оверрайда, чистый конфиг):
 * задача на vl-8b возвращала `no_provider` / «требуется ~17310», после правок —
 * `done` («Канбера»), а в конфиг записалось ctx 16384 / out 8192 / verified 16384,
 * то есть ровно те числа, которые раньше приходилось ставить руками по карточке.
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("../lib/mcp-hub/delegate/models-registry.json", async original => {
  const actual = await original<{ default: Record<string, unknown> }>()
  const { default: fixture } = await import("./fixtures/models-registry.json")
  return { default: { ...actual.default, ...fixture } }
})

import { classifyErrorKind, parseContextLimit } from "../lib/mcp-hub/delegate/llm-client"
import { clampOutputToWindow, validateProvider } from "../lib/mcp-hub/delegate/providers-config"
import { PoolRotator, endpointStateKey } from "../lib/mcp-hub/delegate/rotation"
import type { ResolvedEndpoint } from "../lib/mcp-hub/delegate/rotation"
import type { LLMProvider, ProviderKey, ProviderModel } from "../lib/mcp-hub/delegate/types"

/** Дословное тело, снятое с живого запроса к vl-8b (задача упала на нём). */
const VLLM_BODY =
  "This model's maximum context length is 16384 tokens. However, you requested 16991 tokens " +
  "(607 in the messages, 16384 in the completion). Please reduce the length of the messages or completion."

function rawProvider(models: unknown[]): Record<string, unknown> {
  return {
    id: "nvidia",
    protocol: "openai",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: (models[0] as { id?: string })?.id ?? "m",
    apiKeyEnv: "NVIDIA_API_KEY",
    models,
  }
}

describe("Д76: парсер истинного предела окна из тела 400", () => {
  it("vLLM/NVIDIA: достаёт 16384 из дословного тела живого отказа", () => {
    expect(parseContextLimit(VLLM_BODY)).toBe(16_384)
    // Диагноз при этом остаётся контекстным — парсер вызывается только на нём.
    expect(classifyErrorKind(400, VLLM_BODY)).toBe("context-overflow")
  })

  it("берёт ОКНО, а не запрошенный объём: 16384, не 16991 и не 607", () => {
    const got = parseContextLimit(VLLM_BODY)
    expect(got).not.toBe(16_991)
    expect(got).not.toBe(607)
  })

  it("Anthropic-форма: «prompt is too long: 200001 tokens > 200000 maximum»", () => {
    expect(parseContextLimit("prompt is too long: 200001 tokens > 200000 maximum")).toBe(200_000)
  })

  it("форма в скобках и «of only» тоже разбираются", () => {
    expect(parseContextLimit("Bad request: maximum context length (8192) exceeded")).toBe(8_192)
    expect(parseContextLimit("model has a context window of only 4096 tokens")).toBe(4_096)
  })

  it("тело без числа предела не выдумывает лимит", () => {
    expect(parseContextLimit("Input is too long for this model. Please reduce the length.")).toBeNull()
  })

  it("урок Д70: КВОТНОЕ тело не может быть принято за окно", () => {
    // «Limit 6000» — это TPM тарифа. Если бы оно записалось как окно, модель
    // получила бы навсегда урезанный до 6000 контекст из-за минутной квоты.
    const quota = "Request exceeds the token quota for this minute (TPM): Limit 6000, Requested 12000"
    expect(classifyErrorKind(413, quota)).toBe("generic")
    expect(parseContextLimit(quota)).toBeNull()
  })

  it("не обрезает числа и отклоняет значения вне точного целочисленного диапазона", () => {
    expect(parseContextLimit("maximum context length is 12 tokens")).toBe(12)
    expect(parseContextLimit("maximum context length is 999999999999 tokens")).toBe(999999999999)
    expect(parseContextLimit("maximum context length is 9007199254740992 tokens")).toBeNull()
  })
})

describe("Д76: зажим по выученному пределу переживает реестр (Д46)", () => {
  it("verifiedContextTokens понижает контекст, который реестр только что присвоил", () => {
    // z-ai/glm-5.2 есть в реестре с ctx 1 000 000 — Д46 присваивает его
    // безусловно. Выученный предел обязан оказаться СИЛЬНЕЕ, иначе запись в
    // конфиг была бы затёрта на первой же перезагрузке.
    const p = validateProvider(rawProvider([{ id: "z-ai/glm-5.2", verifiedContextTokens: 32_768 }]))
    expect(p).not.toBeNull()
    expect(p!.models[0].contextTokens).toBe(32_768)
    expect(p!.models[0].verifiedContextTokens).toBe(32_768)
  })

  it("потолок вывода тоже зажат, причём СТРОГО ниже окна", () => {
    const p = validateProvider(
      rawProvider([{ id: "meta/llama-3.2-90b-vision-instruct", verifiedContextTokens: 4_096 }]),
    )
    const m = p!.models[0]
    // Реестр давал ctx 128000 / out 8192 — оба зажаты по проверенному пределу.
    expect(m.contextTokens).toBe(4_096)
    // Просто min(out, предел) дал бы 4096 == окно, и это ВТОРАЯ причина
    // неработоспособности (см. группу про инвариант ниже): бронь съедает окно
    // целиком. Поэтому выход обязан быть строго меньше окна.
    expect(m.maxOutputTokens).toBe(4_096)
  })

  it("только ПОНИЖАЕТ: предел выше паспорта не раздувает окно вверх", () => {
    const p = validateProvider(
      rawProvider([{ id: "totally/unknown-model-2029", contextTokens: 8_192, verifiedContextTokens: 32_768 }]),
    )
    expect(p!.models[0].contextTokens).toBe(8_192)
  })

  it("поле переживает сериализацию конфига (persist пишет весь объект)", () => {
    const p = validateProvider(rawProvider([{ id: "z-ai/glm-5.2", verifiedContextTokens: 32_768 }]))
    const reloaded = validateProvider(rawProvider([JSON.parse(JSON.stringify(p!.models[0]))]))
    expect(reloaded!.models[0].verifiedContextTokens).toBe(32_768)
    expect(reloaded!.models[0].contextTokens).toBe(32_768)
  })

  it("мусор в поле игнорируется, а не обнуляет окно", () => {
    for (const bad of [0, -1, "16384", null]) {
      const p = validateProvider(rawProvider([{ id: "z-ai/glm-5.2", verifiedContextTokens: bad }]))
      expect(p!.models[0].verifiedContextTokens).toBeUndefined()
      expect(p!.models[0].contextTokens).toBe(1_000_000)
    }
  })
})

describe("физический максимум вывода без произвольного деления окна", () => {
  it("вырожденный паспорт out == ctx урезается до половины окна", () => {
    // Замерено живьём: даже ПОСЛЕ того как хаб выучил реальное окно 16384,
    // паспортный выход 16384 оставлял задачу нерабочей — пре-флайт К5 считает
    // used = история + СЫРОЙ maxOutputTokens (worker.ts: usedTokens), то есть
    // 926 + 16384 = 17310 против порога floor(16384 × 0.95) = 15564. Модель
    // отбивалась до запроса с «требуется ~17310», уже по второй причине.
    expect(clampOutputToWindow(16_384, 16_384)).toBe(16_384)
    // 8192 — ровно то значение, которое до этого приходилось прописывать руками
    // по карточке модели; теперь оно выводится из окна само.
  })

  it("out > ctx (реестр может дать и такое) тоже приводится к половине", () => {
    expect(clampOutputToWindow(8_192, 32_768)).toBe(8_192)
  })

  it("нормальный паспорт не трогается вовсе", () => {
    expect(clampOutputToWindow(16_384, 8_192)).toBe(8_192)
    expect(clampOutputToWindow(1_000_000, 32_768)).toBe(32_768)
  })

  it("на крошечных окнах не опускается ниже пола брони", () => {
    // Иначе выход схлопнулся бы в 0 и запрос стал бы бессмысленным.
    expect(clampOutputToWindow(300, 300)).toBe(300)
  })

  it("неизвестные значения оставляет как есть, ничего не выдумывая", () => {
    expect(clampOutputToWindow(undefined, 8_192)).toBe(8_192)
    expect(clampOutputToWindow(16_384, undefined)).toBeUndefined()
  })

  it("после инварианта запрос влезает в окно — арифметика пре-флайта сходится", () => {
    const ctx = 16_384
    const ceiling = clampOutputToWindow(ctx, ctx)!
    const history = 926
    const out = new PoolRotator().effectiveMaxOut(ep(ctx,ceiling),history)
    expect(history + ceiling).toBeGreaterThan(ctx)
    expect(history + out).toBe(ctx)
  })
})

const OPTS = { strategy: "adaptive-speed", exploreRatio: 0.15, warmupSuccesses: 3, sticky: false } as const

function ep(ctx: number, maxOut: number): ResolvedEndpoint {
  return {
    ref: { providerId: "nvidia", model: "vl-8b", keyId: "k" },
    provider: { id: "nvidia" } as LLMProvider,
    model: { id: "vl-8b", enabled: true } as ProviderModel,
    key: { id: "k", enabled: true, apiKeyEnv: "" } as ProviderKey,
    stateKey: endpointStateKey("nvidia", "vl-8b", "k"),
    contextTokens: ctx,
    maxOutputTokens: maxOut,
  }
}

describe("Д76: арифметика отказа и его исправления", () => {
  const PROMPT = 607

  it("паспортное окно 32768 при реальных 16384 даёт запрос 16991 > 16384", () => {
    const r = new PoolRotator()
    // Зажим Д52 считает от ОБЪЯВЛЕННОГО окна: floor(32768×0.95) − 607 − 512 = 14 013,
    // но паспортный потолок 16384 меньше остатка НЕ становится — берётся min,
    // и получается ровно всё реальное окно.
    const out = r.effectiveMaxOut(ep(32_768, 16_384), PROMPT)
    expect(out).toBe(16_384)
    // Именно это число провайдер и назвал в отказе: 607 + 16384 = 16991.
    expect(PROMPT + out).toBe(16_991)
    expect(PROMPT + out).toBeGreaterThan(16_384)
  })

  it("после выучивания предела запрос влезает в реальное окно", () => {
    const r = new PoolRotator()
    // Выученное: ctx 16384, out зажат до 8192 (см. markModelContextLimit).
    const out = r.effectiveMaxOut(ep(16_384, 8_192), PROMPT)
    expect(out).toBe(8_192)
    expect(PROMPT + out).toBeLessThan(16_384)
    // И эндпоинт остаётся выбираемым, а не выпадает из пула.
    const list = [ep(16_384, 8_192)]
    expect(r.hasFittingBudget(list, { ...OPTS, neededPromptTokens: PROMPT })).toBe(true)
  })
})
