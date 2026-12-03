/**
 * §H.3.2 llm-client: устойчивый парсер финального JSON, json-prompt tool-call,
 * маппинг инструментов в оба протокола, ProviderError.status, таймаут → abort.
 */
import { describe, it, expect, afterEach } from "vitest"
import {
  extractJsonObject,
  parseJsonPromptToolCall,
  createWorkerClient,
  ProviderError,
  parseQuotaErrorBody,
} from "@/lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { FakeLLMServer } from "./helpers/fake-llm-server"

const servers: FakeLLMServer[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop()
})

async function server(protocol: "openai" | "anthropic" = "openai"): Promise<FakeLLMServer> {
  const s = new FakeLLMServer(protocol)
  await s.start()
  servers.push(s)
  return s
}

function providerFor(s: FakeLLMServer, protocol: "openai" | "anthropic" = "openai", timeoutMs = 60_000) {
  return validateProvider({
    id: "p",
    protocol,
    baseUrl: s.baseUrl,
    model: "fake-model",
    limits: { requestTimeoutMs: timeoutMs, maxConcurrent: 2, rpm: 0 },
  })!
}

describe("extractJsonObject — устойчивый парсер (§5.3 п.4)", () => {
  it("снимает ```json ...``` фенсы", () => {
    const obj = extractJsonObject('Вот отчёт:\n```json\n{"summary":"ok","steps":[]}\n```\nконец')
    expect(obj).toEqual({ summary: "ok", steps: [] })
  })

  it("игнорирует мусор до и после объекта", () => {
    const obj = extractJsonObject('бла-бла {"a":1} хвост')
    expect(obj).toEqual({ a: 1 })
  })

  it("корректно обрабатывает вложенные скобки в строковых литералах", () => {
    const obj = extractJsonObject('{"text":"тут { скобки } и \\"кавычки\\"","n":2}')
    expect(obj).toEqual({ text: 'тут { скобки } и "кавычки"', n: 2 })
  })

  it("возвращает null, если объекта нет", () => {
    expect(extractJsonObject("совсем без json")).toBeNull()
    expect(extractJsonObject("")).toBeNull()
  })
})

describe("extractJsonObject + requireAnyKey — форма отчёта, а не первый {…}", () => {
  it("пропускает чужой объект и находит настоящий отчёт", () => {
    // Первым идёт сниппет из прозы: без проверки формы он принимался за отчёт,
    // summary выходил пустым и задача падала ложно при сделанной работе.
    const text = 'Прикинем {"n":1,"draft":true} … итог:\n{"summary":"Канберра","steps":[]}'
    expect(extractJsonObject(text)).toEqual({ n: 1, draft: true })
    expect(extractJsonObject(text, { requireAnyKey: ["summary", "steps"] })).toEqual({
      summary: "Канберра",
      steps: [],
    })
  })

  it("достаёт отчёт, уехавший в строковое поле обёртки (экранированный)", () => {
    const text = '{"note":"модель написала: {\\"summary\\":\\"Париж\\",\\"steps\\":[]}"}'
    expect(extractJsonObject(text, { requireAnyKey: ["summary", "steps"] })).toEqual({
      summary: "Париж",
      steps: [],
    })
  })

  it("не считает отчётом объект без summary и без steps", () => {
    expect(extractJsonObject('{"tool":"fs__read","args":{}}', { requireAnyKey: ["summary", "steps"] })).toBeNull()
  })

  it("не меняет поведение по умолчанию на пути tool-call", () => {
    // Расширять поиск здесь опасно: лишний кандидат = выполнение НЕ ТОГО вызова.
    const draft = '{"tool":"fs__read","args":{"path":"a"}} потом {"tool":"fs__write","args":{"path":"b"}}'
    expect(extractJsonObject(draft)).toEqual({ tool: "fs__read", args: { path: "a" } })
  })
})

describe("parseJsonPromptToolCall — эмуляция tool-calling (§2.1)", () => {
  it("парсит {tool, args}", () => {
    const call = parseJsonPromptToolCall('{"tool":"fs__read","args":{"path":"a.txt"}}')
    expect(call?.name).toBe("fs__read")
    expect(call?.arguments).toEqual({ path: "a.txt" })
  })

  it("принимает синоним arguments и пустые args", () => {
    const call = parseJsonPromptToolCall('решаю вызвать: {"tool":"x__y","arguments":null}')
    expect(call?.name).toBe("x__y")
    expect(call?.arguments).toEqual({})
  })

  it("возвращает null без имени инструмента", () => {
    expect(parseJsonPromptToolCall('{"args":{"a":1}}')).toBeNull()
  })
})

describe("адаптеры на fake-llm-server (§2.1)", () => {
  it("openai: маппит инструменты и парсит tool_calls из ответа", async () => {
    const s = await server("openai")
    s.enqueue({ kind: "tool_calls", calls: [{ name: "fs__read", args: { path: "a" } }] })
    const client = createWorkerClient(providerFor(s, "openai"))
    const res = await client.complete({
      messages: [{ role: "user", content: "прочитай" }],
      tools: [{ name: "fs__read", description: "чтение", inputSchema: { type: "object" } }],
    })
    expect(res.toolCalls).toHaveLength(1)
    expect(res.toolCalls[0].name).toBe("fs__read")
    expect(res.toolCalls[0].arguments).toEqual({ path: "a" })
    // Инструменты действительно ушли в теле запроса (native tools).
    const body = s.requests[0].body as { tools?: unknown[] }
    expect(Array.isArray(body.tools)).toBe(true)
    expect(body.tools).toHaveLength(1)
  })

  it("anthropic: парсит tool_use и текст", async () => {
    const s = await server("anthropic")
    s.enqueue({ kind: "tool_calls", text: "думаю", calls: [{ name: "b__y", args: { i: 1 } }] })
    const client = createWorkerClient(providerFor(s, "anthropic"))
    const res = await client.complete({
      messages: [{ role: "user", content: "сделай" }],
      tools: [{ name: "b__y", description: "d", inputSchema: { type: "object" } }],
    })
    expect(res.toolCalls[0].name).toBe("b__y")
    expect(res.text).toContain("думаю")
    expect(s.requests[0].path).toContain("/v1/messages")
  })

  it("4xx → ProviderError.status=400", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 400 })
    const client = createWorkerClient(providerFor(s))
    await expect(
      client.complete({ messages: [{ role: "user", content: "x" }] }),
    ).rejects.toMatchObject({ name: "ProviderError", status: 400 })
  })

  it("5xx → ProviderError.status=503", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 503 })
    const client = createWorkerClient(providerFor(s))
    const err = await client.complete({ messages: [{ role: "user", content: "x" }] }).catch((e) => e)
    expect(err).toBeInstanceOf(ProviderError)
    expect(err.status).toBe(503)
  })

  it("429 с retry-after прокидывает retryAfterMs", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 429, retryAfterSec: 7 })
    const client = createWorkerClient(providerFor(s))
    const err = await client.complete({ messages: [{ role: "user", content: "x" }] }).catch((e) => e)
    expect(err.status).toBe(429)
    expect(err.retryAfterMs).toBe(7000)
  })

  it("зависший сервер прерывается по requestTimeoutMs (abort)", async () => {
    const s = await server()
    s.enqueue({ kind: "hang" })
    // requestTimeoutMs валидатором зажимается снизу до 1000мс.
    const client = createWorkerClient(providerFor(s, "openai", 1200))
    const start = Date.now()
    const err = await client.complete({ messages: [{ role: "user", content: "x" }] }).catch((e) => e)
    // Прервано по таймауту (~1200мс), а не зависло на requestTimeout по умолчанию.
    expect(err).toBeInstanceOf(Error)
    expect(Date.now() - start).toBeLessThan(5_000)
    // Запрос дошёл до сервера и был разорван клиентом (флаг ставится асинхронно).
    expect(s.completionCount).toBe(1)
  })
})

// ===========================================================================
// Н7 (TZ-rotation-audit): квоты Gemini-стиля из JSON-тела 429 (RetryInfo)
// ===========================================================================
describe("Н7 parseQuotaErrorBody: Gemini-style 429 JSON body", () => {
  // Реалистичная фикстура ответа Google AI Studio 429 (RESOURCE_EXHAUSTED).
  const geminiBody = JSON.stringify({
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: "Quota exceeded",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            { quotaMetric: "generativelanguage.googleapis.com/generate_content_requests_per_minute", quotaValue: "1000" },
            { quotaMetric: "generativelanguage.googleapis.com/generate_content_requests_per_day", quotaValue: "250" },
          ],
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "17s" },
      ],
    },
  })

  it("извлекает rpm=1000/rpd=250 точно и retryAfterMs из retryDelay", () => {
    const { limits, retryAfterMs } = parseQuotaErrorBody(geminiBody)
    expect(limits.rpm?.limit).toBe(1000)
    expect(limits.rpd?.limit).toBe(250)
    // 429 QuotaFailure = размерность исчерпана: remaining=0 (ротатор выберет её).
    expect(limits.rpm?.remaining).toBe(0)
    expect(limits.rpd?.remaining).toBe(0)
    expect(retryAfterMs).toBe(17_000)
  })

  it("токеновые метрики → tpm/tokens-day", () => {
    const body = JSON.stringify({
      error: {
        details: [
          {
            "@type": "google.rpc.QuotaFailure",
            violations: [
              { quotaMetric: "x/generate_content_input_tokens_per_minute", quotaValue: "32000" },
              { quotaMetric: "x/generate_content_tokens_per_day", quotaValue: "1000000" },
            ],
          },
        ],
      },
    })
    const { limits } = parseQuotaErrorBody(body)
    expect(limits.tpm?.limit).toBe(32000)
    expect(limits["tokens-day"]?.limit).toBe(1_000_000)
  })

  it("не-JSON / пустое тело → пустой результат без исключений", () => {
    expect(parseQuotaErrorBody("not json").limits).toEqual({})
    expect(parseQuotaErrorBody("").retryAfterMs).toBeNull()
    expect(parseQuotaErrorBody(null).limits).toEqual({})
    expect(parseQuotaErrorBody(JSON.stringify({ error: { message: "boom" } })).limits).toEqual({})
  })
})

/**
 * Д36: reasoning-модели (Groq `openai/gpt-oss-*`, DeepSeek R1) при коротком
 * запросе завершаются с `finish_reason: stop`, ПУСТЫМ `content` и ответом целиком
 * в поле `reasoning`. Хаб читал только `content`, получал "" и слал холостые
 * ре-промпты «верни валидный JSON» — до 4 лишних вызовов на простейшую задачу,
 * попутно выжигая минутную квоту (на живом Groq: 71 с против 2 с).
 */
describe("Д36: ответ в поле reasoning при пустом content", () => {
  const REPLY = '{"summary":"четыре","steps":[]}'

  it("openai JSON: пустой content + reasoning → текст берётся из reasoning", async () => {
    const s = await server("openai")
    s.enqueue({ kind: "reasoning_only", reasoning: REPLY })
    const res = await createWorkerClient(providerFor(s, "openai")).complete({
      messages: [{ role: "user", content: "2+2?" }],
    })
    expect(res.text).toBe(REPLY)
    // Ровно один вызов: раньше пустой text приводил к череде ре-промптов.
    expect(s.completionCount).toBe(1)
  })

  it("openai SSE: дельты только в reasoning → текст не теряется", async () => {
    const s = await server("openai")
    s.enableStreaming(5, 1)
    s.enqueue({ kind: "reasoning_only", reasoning: REPLY })
    const res = await createWorkerClient(providerFor(s, "openai")).complete({
      messages: [{ role: "user", content: "2+2?" }],
    })
    expect(res.text).toBe(REPLY)
  })

  it("NVIDIA NIM: поле называется reasoning_content — тоже подхватывается", async () => {
    // Проверено живым запросом к z-ai/glm-5.2 через integrate.api.nvidia.com:
    // в message приходят content + reasoning_content, а не reasoning.
    const s = await server("openai")
    s.enqueue({ kind: "reasoning_only", reasoning: REPLY, field: "reasoning_content" })
    const res = await createWorkerClient(providerFor(s, "openai")).complete({
      messages: [{ role: "user", content: "2+2?" }],
    })
    expect(res.text).toBe(REPLY)
  })

  it("NVIDIA NIM в SSE: дельты reasoning_content не теряются", async () => {
    const s = await server("openai")
    s.enableStreaming(5, 1)
    s.enqueue({ kind: "reasoning_only", reasoning: REPLY, field: "reasoning_content" })
    const res = await createWorkerClient(providerFor(s, "openai")).complete({
      messages: [{ role: "user", content: "2+2?" }],
    })
    expect(res.text).toBe(REPLY)
  })

  it("reasoning НЕ подмешивается, когда content непустой", async () => {
    const s = await server("openai")
    s.enqueue({ kind: "text", text: '{"summary":"из content","steps":[]}' })
    const res = await createWorkerClient(providerFor(s, "openai")).complete({
      messages: [{ role: "user", content: "2+2?" }],
    })
    // Рассуждение — внутренний черновик модели, а не результат: подмешивать его в
    // готовый ответ нельзя, иначе отчёт воркера засорится «мыслями».
    expect(res.text).toBe('{"summary":"из content","steps":[]}')
  })
})

describe("Д58 parseQuotaErrorBody: текстовый формат Groq (лимит назван в message)", () => {
  const groqBody = (msg: string) => JSON.stringify({ error: { message: msg, type: "tokens", code: "rate_limit_exceeded" } })

  it("413 TPM: берёт названный лимит, но НЕ выставляет remaining", () => {
    // У 413 есть только Requested — окно не исчерпано, запрос просто не влез.
    // remaining=0 повесил бы ложное удержание вместо урезания резерва вывода.
    const { limits } = parseQuotaErrorBody(
      groqBody(
        "Request too large for model `llama-3.1-8b-instant` in organization org_x service tier `on_demand` on tokens per minute (TPM): Limit 6000, Requested 8645, please reduce your message size and try again.",
      ),
    )
    expect(limits.tpm?.limit).toBe(6000)
    expect(limits.tpm?.remaining).toBeUndefined()
  })

  it("429 TPD: из Limit и Used выводит remaining", () => {
    const { limits } = parseQuotaErrorBody(
      groqBody("Rate limit reached for model `x` on tokens per day (TPD): Limit 200000, Used 166380, Requested 2000."),
    )
    expect(limits["tokens-day"]).toEqual({ limit: 200000, remaining: 33620 })
  })

  it("маппит RPM/RPD на свои размерности", () => {
    expect(parseQuotaErrorBody(groqBody("… on requests per minute (RPM): Limit 30, Used 30, Requested 1")).limits.rpm)
      .toEqual({ limit: 30, remaining: 0 })
    expect(parseQuotaErrorBody(groqBody("… on requests per day (RPD): Limit 14400, Used 100, Requested 1")).limits.rpd)
      .toEqual({ limit: 14400, remaining: 14300 })
  })

  it("не путается с прочими сообщениями и мусором", () => {
    expect(parseQuotaErrorBody(groqBody("context_length_exceeded: too many tokens")).limits).toEqual({})
    expect(parseQuotaErrorBody(groqBody("on tokens per minute (TPM): Limit 0, Requested 5")).limits).toEqual({})
  })
})
