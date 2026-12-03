/**
 * Д74: бронь под ответ пересчитывается ПЕРЕД КАЖДЫМ запросом.
 *
 * Регрессия, которую закрывает этот тест. Бронь считалась один раз при создании
 * сессии, когда истории ещё нет (`promptTokens = 0`), и в запрос уходила
 * неизменной. Пока промпт мал — сходится. Но результат tool-call раздувает
 * историю, а бронь остаётся паспортной, и СУММА пробивает tpm ключа.
 *
 * Замер на groq (openai/gpt-oss-120b, free tier, tpm 8000):
 *   первый запрос  — прошёл, модель вызвала grep_files
 *   второй запрос  — HTTP 413 «Requested 8390 > Limit 8000»
 *                    = промпт 4294 + бронь 4096
 * При этом ВСЯ задача стоила 1837 токенов, то есть в лимит влезала вчетверо:
 * отказ создавал сам хаб, а не тариф. Внешне это выглядело как «модель
 * непригодна на бесплатном тарифе» — ошибочный вывод, стоивший двух прогонов.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"
import { textResult } from "./helpers/fake-host"
import { estimateTokens } from "@/lib/mcp-hub/tokens"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  cleanups.splice(0).forEach((c) => c())
  await Promise.all(servers.splice(0).map((s) => s.stop()))
})

function harness(seed: ProviderOpts[]): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  servers.push(s)
  return s
}

/** Оценка промпта запроса той же формулой, что считает сам хаб. */
function promptTokensOf(req: { body: Record<string, unknown> }): number {
  const msgs = (req.body.messages as Array<{ content?: unknown }>) ?? []
  return msgs.reduce((sum, m) => sum + estimateTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")), 0)
}

/** Тесный tpm: паспортная бронь 4096 в него не влезает вместе с промптом. */
const TPM = 4_000
/** Свободный tpm: урезать нечего, бронь должна остаться паспортной. */
const TPM_LOOSE = 100_000
/** tpm выше порога отсечки 10240, на котором ломалось урезание по сырому лимиту. */
const TPM_HIGH = 12_000
/** Паспортный потолок вывода: заведомо больше, чем оставляет tpm после промпта. */
const CEILING = 4_096

describe("Д74: бронь под ответ живая, а не посчитанная при создании сессии", () => {
  it("после результата инструмента бронь урезается, и промпт+бронь не пробивают tpm", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__read", args: { path: "/big.txt" } }], inputTokens: 710 },
      { kind: "text", text: finalReport("прочитал файл"), inputTokens: 1790 },
    )
    const h = harness([
      {
        id: "p",
        baseUrl: s.baseUrl,
        freeTokens: true,
        maxOutputTokens: CEILING,
        outputFloor:128,
        models: [{ id: "fake-model", declaredLimits: { tpm: TPM } }],
      },
    ])
    // Крупный результат инструмента — то самое, что раздувает промпт ко второй
    // итерации (в замере на groq это была выдача grep_files).
    h.host.addTool("fs__read", {
      handler: () => textResult("строка найденного кода в файле проекта; ".repeat(70)),
    })

    const res = await h.service.callDelegate({ task: "прочитай /big.txt и отчитайся", tools: ["fs__read"] })

    expect(res.status).toBe("done")
    const reqs = s.requests.filter((r) => typeof r.body.max_tokens === "number")
    expect(reqs.length).toBeGreaterThanOrEqual(2)

    const reserves = reqs.map((r) => Number(r.body.max_tokens))
    const prompts = reqs.map(promptTokensOf)
    // Промпт действительно вырос — иначе тест проверял бы не тот сценарий.
    expect(prompts[1]).toBeGreaterThan(prompts[0])
    // Суть Д74: бронь второго запроса УРЕЗАНА относительно первого. До правки
    // здесь стояло равенство (обе — паспортные), и сумма пробивала tpm.
    expect(reserves[1]).toBeLessThan(reserves[0])
    // Главный инвариант: ни один запрос не просит у провайдера больше tpm.
    for (const [i, reserve] of reserves.entries()) {
      expect(prompts[i] + reserve).toBeLessThanOrEqual(TPM)
    }
  })

  it("модель с крупным tpm не выпадает из пула навсегда", async () => {
    // Второе место того же дефекта. Урезание считало room от СЫРОГО lim, а fits
    // сравнивает сумму с lim*0.95. При lim*(1-0.95) > 512 запрос не влезал
    // никогда: условие истинно даже при пустом окне, ожидание не сходилось.
    // Порог отсечки — lim > 512/0.05 = 10240, поэтому gpt-oss-120b (8000) шёл,
    // а llama-3.3-70b-versatile (12000) падал на всех задачах замера.
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("готово") })
    const h = harness([
      {
        id: "p",
        baseUrl: s.baseUrl,
        freeTokens: true,
        maxOutputTokens: 32_768,
        outputFloor:128,
        models: [{ id: "fake-model", declaredLimits: { tpm: TPM_HIGH } }],
      },
    ])

    const res = await h.service.callDelegate({ task: "ответь коротко" })

    expect(res.status).toBe("done")
    const req = s.requests.find((r) => typeof r.body.max_tokens === "number")
    expect(req).toBeDefined()
    // Бронь должна влезать в тот порог, против которого её проверяет fits.
    expect(promptTokensOf(req!) + Number(req!.body.max_tokens)).toBeLessThanOrEqual(Math.floor(TPM_HIGH * 0.95))
  })

  it("на коротком промпте бронь остаётся паспортной: урезание не срабатывает впустую", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("готово") })
    const h = harness([
      {
        id: "p",
        baseUrl: s.baseUrl,
        freeTokens: true,
        maxOutputTokens: CEILING,
        models: [{ id: "fake-model", declaredLimits: { tpm: TPM_LOOSE } }],
      },
    ])

    const res = await h.service.callDelegate({ task: "коротко ответь" })

    expect(res.status).toBe("done")
    const first = s.requests.find((r) => typeof r.body.max_tokens === "number")
    expect(Number(first?.body.max_tokens)).toBe(CEILING)
  })
})
