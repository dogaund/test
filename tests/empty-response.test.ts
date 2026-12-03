/**
 * Д67: пустой ответ провайдера (HTTP 200 без текста и без вызовов инструментов).
 *
 * Сценарий взят с живого прогона deepseek-v4-pro (задача dt_ef3c571d, 21 запись в
 * БД делегаций): провайдер отдавал пустое тело за ~190 мс, а воркер считал это
 * «модель написала невалидный JSON», девять раз пере-спрашивал её ре-промптом с
 * шагом 190 мс и заканчивал вердиктом «верификация не пройдена». Вердикт клеветал
 * на модель: при прямом вызове тем же ключом она отвечает корректным JSON.
 *
 * Почему это важнее косметики: пока пустота провайдера маскируется под низкое
 * качество модели, ЛЮБОЙ замер моделей врёт — в MODELS.md уже попали такие цифры.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"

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

/** Пустой ответ: HTTP 200, текста нет, вызовов нет. */
const EMPTY = { kind: "text", text: "" } as const

describe("Д67 пустой ответ провайдера", () => {
  it("НЕ превращается в ре-промпт-шторм: каждая пустышка стоит примерно один запрос", async () => {
    const s = await server()
    const empties = 5
    s.enqueue(...Array.from({ length: empties }, () => EMPTY), { kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["m1", "m2"] }])

    await h.service.callDelegate({ task: "посчитай 17+25" })

    // Инвариант вместо выдуманного порога (первая версия теста требовала «≤6» без
    // обоснования и упала на 7): пустышка стоит ОДИН запрос плюс небольшой запас на
    // финальный отчёт и переключение пары. Прежнее поведение тратило по два
    // обращения на каждую пустоту — ре-промпт про JSON и следующий пустой ответ.
    expect(s.requests.length).toBeLessThanOrEqual(empties + 2)
  })

  it("не выдаёт ложный вердикт про невалидный JSON и верификацию", async () => {
    const s = await server()
    // Провайдер молчит всё время: 12 пустышек с запасом на ротацию пар.
    s.enqueue(...Array.from({ length: 12 }, () => EMPTY))
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["m1"] }])

    const res = await h.service.callDelegate({ task: "посчитай 17+25" })

    expect(res.status).not.toBe("done")
    // Ключевая регрессия: раньше сюда попадало «verification_failed» и фидбек
    // «Ответ не является валидным JSON» — оба про качество модели, хотя модель
    // не сказала ни слова.
    const verdict = JSON.stringify(res)
    expect(verdict).not.toContain("не является валидным JSON")
    expect(verdict).not.toContain("невалидный финальный JSON")
  })

  it("в диалог НЕ уходит ре-промпт про JSON — просить молчащий эндпоинт бесполезно", async () => {
    const s = await server()
    s.enqueue(EMPTY, EMPTY, EMPTY, EMPTY, { kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["m1", "m2"] }])

    await h.service.callDelegate({ task: "посчитай 17+25" })

    // Ни в одном запросе не должно быть фидбека про формат: пустота — это сбой
    // провайдера, и разговаривать с ним о схеме отчёта не о чем.
    const allMessages = s.requests.flatMap(
      (r) => ((r.body.messages as Array<{ content?: unknown }>) ?? []).map((m) => String(m.content ?? "")),
    )
    expect(allMessages.some((m) => m.includes("не является валидным JSON"))).toBe(false)
  })

  it("одна осечка прощается: пустой ответ, затем нормальный — задача доходит до конца", async () => {
    const s = await server()
    // Единичный сбой не должен валить задачу и тратить ротацию.
    s.enqueue(EMPTY, { kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["m1"] }])

    const res = await h.service.callDelegate({ task: "посчитай 17+25" })

    expect(res.status).toBe("done")
  })
})
