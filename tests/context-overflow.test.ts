/**
 * К2: лестница восстановления после «промпт не влез в окно».
 *
 * Проверяется поведение системы, а не только тексты: 400 с признаком
 * переполнения контекста НЕ должен убивать задачу «внутренней ошибкой» —
 * сначала сжатие/свитч окна, и только если вмещающего окна в пуле нет, задача
 * падает как `no_provider` с диагностикой «контекст не вмещается».
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"
import { classifyErrorKind } from "../lib/mcp-hub/delegate/llm-client"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

/** Тело 400, которое классификатор К2 распознаёт как переполнение окна. */
const OVERFLOW_BODY = JSON.stringify({
  error: { message: "This model's maximum context length is 8192 tokens, however you requested 9000 tokens" },
})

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

describe("К2: 400 «контекст не влез»", () => {
  it("единственный эндпоинт: задача падает context_overflow с диагностикой, а не internal", async () => {
    const s = await server()
    // Провайдер стабильно отвергает промпт по размеру окна — сжимать нечего
    // (история пустая), бóльшего окна в пуле нет.
    s.enqueue(
      { kind: "error", status: 400, body: OVERFLOW_BODY },
      { kind: "error", status: 400, body: OVERFLOW_BODY },
      { kind: "error", status: 400, body: OVERFLOW_BODY },
      { kind: "error", status: 400, body: OVERFLOW_BODY },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "очень большая задача" })

    expect(res.status).toBe("failed")
    // Ключевая регрессия: причина не маскируется под internal, а сообщение
    // содержит понятную диагностику про окно контекста.
    expect(res.reason).toBe("context_overflow")
    // Новый код несёт машиночитаемое «повтор бесполезен»: окно меньше запроса.
    expect(res.retryable).toBe(false)
    expect(res.summary.toLowerCase()).toContain("контекст")
  })

  it("Д26: эндпоинт не в пуле — диагноз про пул, а не ложное «не вмещается»", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("не должно быть вызвано"), outputTokens: 5 })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    // Убираем эндпоинт из пула — ровно конфигурация живого инцидента (модели
    // провайдера сидели в excludedEndpoints, пул их не содержал).
    const def = h.service.listPools().find((x) => x.isDefault)!
    expect(h.service.updatePool(def.id, { endpoints: [] }).ok).toBe(true)

    // Провайдер задаётся ЯВНО: только на этом пути `selectProvider` не проверяет
    // членство в пуле (явно запрошенный провайдер не подменяется молча), поэтому
    // задача доходит до выбора модели с пустым списком кандидатов. При авто-выборе
    // раньше срабатывает ранняя проверка «нет доступных провайдеров-воркеров».
    const res = await h.service.callDelegate({ task: "крошечная задача", provider: "p" })

    expect(res.status).toBe("failed")
    expect(res.reason).toBe("no_provider")
    // Раньше `hasFitting([])` возвращал false и крошечная задача получала
    // «запрос (~8 токенов) не вмещается ни в одну модель» при окне 131K —
    // диагноз уводил в несуществующую проблему с контекстом.
    expect(res.summary.toLowerCase()).not.toContain("не вмещается")
    expect(res.summary.toLowerCase()).toContain("пул")
    expect(s.completionCount).toBe(0)
  })

  it("в пуле есть модель с бóльшим окном → задача переезжает на неё и завершается", async () => {
    const small = await server()
    const big = await server()
    // Маленькое окно всегда отвечает 400 «не влез»; большое — сразу отчёт.
    small.enqueue(
      { kind: "error", status: 400, body: OVERFLOW_BODY },
      { kind: "error", status: 400, body: OVERFLOW_BODY },
      { kind: "error", status: 400, body: OVERFLOW_BODY },
    )
    big.enqueue({ kind: "text", text: finalReport("влезло в большое окно") })

    // small дешевле ⇒ выбирается первым; окно 8k против 128k у big.
    const h = harness([
      {
        id: "small",
        baseUrl: small.baseUrl,
        pricing: { inputPer1M: 1, outputPer1M: 1 },
        models: [{ id: "fake-model", contextTokens: 8_192 }],
      },
      {
        id: "big",
        baseUrl: big.baseUrl,
        pricing: { inputPer1M: 5, outputPer1M: 5 },
        models: [{ id: "fake-model", contextTokens: 128_000 }],
      },
    ])

    const res = await h.service.callDelegate({ task: "задача с большим контекстом" })

    expect(res.status).toBe("done")
    expect(res.provider).toBe("big")
    expect(big.completionCount).toBeGreaterThanOrEqual(1)
  })
})

describe("Д70: квота — это не окно контекста", () => {
  // Замерено до правки: все четыре тела уходили в "context-overflow", потому что
  // обороты «too many tokens» / «reduce the length» / «exceeds the token»
  // встречаются и в текстах про TPM/TPD. Лечение при этом противоположное:
  // окно надо менять, квоту — ждать.
  const QUOTA_BODIES = [
    "Request exceeds the token quota for this minute (TPM): Limit 6000, Requested 12000",
    "Too many input tokens for tokens per minute (TPM) quota: Limit 6000, Requested 9000",
    "Request too large on tokens per day (TPD): Limit 200000, Used 199000. Please reduce the length of your request.",
    "Quota exceeded: exceeds the tokens per minute limit, retry after 60s",
    // Живой инцидент из MODELS.md: max_tokens=127000 при TPM 6000.
    "Request too large for model `llama-3.1-8b-instant` on tokens per minute (TPM): Limit 6000, Requested 127036, please reduce your message size and try again.",
  ]

  it.each(QUOTA_BODIES)("квотное тело не считается переполнением окна: %s", (body) => {
    expect(classifyErrorKind(413, body)).toBe("generic")
  })

  // Обратная сторона: правка не должна «вылечить» диагноз ценой потери
  // настоящего переполнения окна.
  const WINDOW_BODIES = [
    "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.",
    "input is too long for requested model",
    "prompt is too long: 9000 tokens",
    "Please reduce the length of the messages: too many tokens",
    "exceeds the maximum context size",
  ]

  it.each(WINDOW_BODIES)("настоящее переполнение окна распознаётся: %s", (body) => {
    expect(classifyErrorKind(400, body)).toBe("context-overflow")
  })

  it("однозначный оборот про окно сильнее упоминания квоты рядом", () => {
    // Порядок проверок: сильные оконные маркеры идут ДО квотных, иначе тело,
    // где провайдер заодно назвал тариф, потеряло бы верный диагноз.
    expect(
      classifyErrorKind(400, "maximum context length is 8192 tokens (plan limit: tokens per minute 6000)"),
    ).toBe("context-overflow")
  })

  it("капability-ошибка не перехватывается ни квотой, ни окном", () => {
    expect(classifyErrorKind(400, "`tool calling` is not supported with this model")).toBe("tools-unsupported")
  })

  it("NIM-формулировка «Tool use has not been enabled … unsupported» → tools-unsupported", () => {
    // Живой отказ nvidia/llama-3.1-nemoguard-8b-content-safety: ни «tool
    // calling», ни «does not support» в теле нет — прежде уходил в generic и
    // валил задачу целиком, хотя рядом в пуле стояли способные модели.
    const body =
      '{"error":"Tool use has not been enabled, because it is unsupported by nvidia/llama-3.1-nemoguard-8b-content-safety."}'
    expect(classifyErrorKind(400, body)).toBe("tools-unsupported")
  })

  it("Д76: vLLM «auto tool choice requires --enable-auto-tool-choice» → tools-unsupported", () => {
    // Живой текст с эндпоинта: сервер умеет инструменты, но запущен без флагов.
    const body =
      '{"object":"error","message":"\"auto\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set","type":"BadRequestError","code":400}'
    expect(classifyErrorKind(400, body)).toBe("tools-unsupported")
    // И по литералу флага, если провайдер сформулирует иначе.
    expect(classifyErrorKind(400, "please launch vLLM with --enable-auto-tool-choice")).toBe("tools-unsupported")
  })

  it("Д76: маркер tool-choice НЕ ловит квотные и оконные тела (нет ложных срабатываний)", () => {
    // Позитивный контроль: рядом стоящее слово «tool» в квотном/оконном тексте
    // не должно уводить диагноз в tools-unsupported.
    expect(classifyErrorKind(400, "maximum context length is 8192 tokens")).toBe("context-overflow")
    expect(
      classifyErrorKind(413, "Request exceeds the token quota for this minute (TPM): Limit 6000"),
    ).toBe("generic")
  })

  it("квотный 413 от провайдера не даёт задаче контекстный диагноз", async () => {
    const s = await server()
    // Провайдер отвечает ровно тем 413, что видели живьём на groq.
    const QUOTA_413 = JSON.stringify({
      error: {
        message:
          "Request too large for model `fake-model` on tokens per minute (TPM): Limit 6000, Requested 127036, please reduce your message size and try again.",
      },
    })
    s.enqueue(
      { kind: "error", status: 413, body: QUOTA_413 },
      { kind: "error", status: 413, body: QUOTA_413 },
      { kind: "error", status: 413, body: QUOTA_413 },
      { kind: "error", status: 413, body: QUOTA_413 },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "крошечная задача", provider: "p" })

    expect(res.status).toBe("failed")
    // Главное: причина не подписана окном контекста. Окно тут ни при чём —
    // в сообщении должна остаться квотная суть (лимит/TPM).
    expect(res.summary.toLowerCase()).not.toContain("контекст не вмещается")
  })
})
