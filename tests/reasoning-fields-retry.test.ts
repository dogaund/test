/**
 * Ретрай без reasoning-полей после 400 «property is unsupported».
 *
 * Живой инцидент: groq (openai/gpt-oss-120b) отвечает 400
 * «property 'chat_template_kwargs' is unsupported» на поле, которое хаб
 * добавляет всем OpenAI-совместимым эндпоинтам ради NVIDIA NIM. Комментарий в
 * applyReasoningToOpenAIBody обещал «неизвестные поля серверы отбрасывают» —
 * groq опровергает это, и задача падала без единой попытки восстановления.
 * Лечение: если 400 называет наше поле по имени, повторить ОДИН раз без
 * reasoning-полей на том же эндпоинте.
 */
import { describe, it, expect, afterEach } from "vitest"
import { createWorkerClient, ProviderError } from "../lib/mcp-hub/delegate/llm-client"
import type { LLMProvider } from "../lib/mcp-hub/delegate/types"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"

const servers: FakeLLMServer[] = []

afterEach(async () => {
  await Promise.all(servers.map((s) => s.stop()))
  servers.length = 0
})

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer("openai")
  await s.start()
  servers.push(s)
  return s
}

/** Минимальный провайдер с включённой глубиной размышления у активной модели. */
function provider(baseUrl: string): LLMProvider {
  return {
    id: "p",
    label: "p",
    protocol: "openai",
    baseUrl,
    model: "fake-model",
    enabled: true,
    freeTokens: true,
    models: [{ id: "fake-model", reasoningEffort: "high" }],
    capabilities: { vision: "none", toolCalling: "native", maxContextTokens: 32_768, maxOutputTokens: 512 },
    limits: { requestTimeoutMs: 10_000, maxConcurrent: 2, rpm: 0 },
    pricing: { inputPer1M: 0, outputPer1M: 0 },
  } as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as LLMProvider
}

const KWARGS_REJECTED_400 = JSON.stringify({
  error: { message: "property 'chat_template_kwargs' is unsupported", type: "invalid_request_error" },
})

describe("ретрай без reasoning-полей (groq: chat_template_kwargs unsupported)", () => {
  it("400 с именем нашего поля → повтор без него на том же эндпоинте, ответ доходит", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 400, body: KWARGS_REJECTED_400 }, { kind: "text", text: finalReport("ок") })

    const client = createWorkerClient(provider(s.baseUrl))
    const res = await client.complete({ messages: [{ role: "user", content: "привет" }] })

    expect(res.text).toContain("ок")
    expect(s.completionCount).toBe(2)
    // A kwargs rejection must not discard an independent effort field.
    expect(s.requests[0].body).toHaveProperty("chat_template_kwargs")
    expect(s.requests[0].body).toHaveProperty("reasoning_effort")
    expect(s.requests[1].body).not.toHaveProperty("chat_template_kwargs")
    expect(s.requests[1].body.reasoning_effort).toBe("high")
  })

  it("чужой 400 (окно контекста) ретрая не получает — прежняя классификация цела", async () => {
    const s = await server()
    s.enqueue({
      kind: "error",
      status: 400,
      body: JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens" } }),
    })

    const client = createWorkerClient(provider(s.baseUrl))
    const err = await client.complete({ messages: [{ role: "user", content: "привет" }] }).then(
      () => null,
      (e: unknown) => e,
    )

    expect(err).toBeInstanceOf(ProviderError)
    expect((err as ProviderError).kind).toBe("context-overflow")
    // Ровно один запрос: reasoning-поля не при чём — повтор не положен.
    expect(s.completionCount).toBe(1)
  })

  it("повтор тоже упал → наружу уходит ошибка ПОВТОРА, лишних попыток нет", async () => {
    const s = await server()
    s.enqueue(
      { kind: "error", status: 400, body: KWARGS_REJECTED_400 },
      { kind: "error", status: 400, body: JSON.stringify({ error: { message: "tool calling is not supported" } }) },
    )

    const client = createWorkerClient(provider(s.baseUrl))
    const err = await client.complete({ messages: [{ role: "user", content: "привет" }] }).then(
      () => null,
      (e: unknown) => e,
    )

    expect(err).toBeInstanceOf(ProviderError)
    // Классифицирована ошибка второго ответа, а не первого.
    expect((err as ProviderError).kind).toBe("tools-unsupported")
    expect(s.completionCount).toBe(2)
  })
})
