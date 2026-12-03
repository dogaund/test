/**
 * §1 — Streaming-режим: TTFT и время генерации снимаются из SSE-потока
 * (первый→последний токен), а не из wall-clock всего запроса.
 */
import { describe, it, expect, afterEach } from "vitest"
import { createWorkerClient } from "@/lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"

const servers: FakeLLMServer[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop()
})

async function streamingServer(protocol: "openai" | "anthropic", ttftMs = 60, tokenMs = 10): Promise<FakeLLMServer> {
  const s = new FakeLLMServer(protocol)
  s.enableStreaming(ttftMs, tokenMs)
  await s.start()
  servers.push(s)
  return s
}

function providerFor(s: FakeLLMServer, protocol: "openai" | "anthropic") {
  return validateProvider({
    id: "p",
    protocol,
    baseUrl: s.baseUrl,
    model: "fake-model",
    limits: { requestTimeoutMs: 60_000, maxConcurrent: 2, rpm: 0 },
  })!
}

for (const protocol of ["openai", "anthropic"] as const) {
  describe(`streaming timing (${protocol})`, () => {
    it("измеряет TTFT и время генерации из стрима", async () => {
      const s = await streamingServer(protocol, 60, 10)
      s.enqueue({ kind: "text", text: finalReport("streamed answer with several chunks of text"), outputTokens: 24 })
      const client = createWorkerClient(providerFor(s, protocol))
      const res = await client.complete({ messages: [{ role: "user", content: "hi" }] })

      expect(res.text.length).toBeGreaterThan(0)
      expect(res.timing.ttftMs).not.toBeNull()
      expect(res.timing.ttftMs as number).toBeGreaterThanOrEqual(40)
      expect(res.timing.genMs).not.toBeNull()
      expect(res.timing.genMs as number).toBeGreaterThan(0)
    })

    it("probe возвращает холодный замер TTFT/TPS", async () => {
      const s = await streamingServer(protocol, 50, 8)
      s.enqueue({ kind: "text", text: "Hello there, this is a probe reply.", outputTokens: 12 })
      const client = createWorkerClient(providerFor(s, protocol))
      const probe = await client.probe()

      expect(probe.ttftMs).not.toBeNull()
      expect(probe.ttftMs as number).toBeGreaterThanOrEqual(30)
      expect(probe.outputTokens).toBeGreaterThan(0)
    })
  })
}

describe("Д27: замер генерации от провайдера точнее промежутка чанков", () => {
  it("слипшиеся чанки не завышают TPS, когда провайдер сообщил completion_time", async () => {
    // tokenMs=0: сервер шлёт чанки без задержек — так выглядит буферизованная
    // выдача (реальный Groq: 39 токенов в 9 чанках, промежуток 17 мс против
    // 81 мс фактической генерации, то есть TPS завышался в 4.8 раза).
    const s = await streamingServer("openai", 60, 0)
    s.reportCompletionTime(0.2) // 200 мс генерации на стороне провайдера
    s.enqueue({ kind: "text", text: finalReport("burst delivered answer"), outputTokens: 40 })
    const client = createWorkerClient(providerFor(s, "openai"))
    const res = await client.complete({ messages: [{ role: "user", content: "hi" }] })

    expect(res.timing.genMsSource).toBe("server")
    expect(res.timing.genMs).toBe(200)
    // 40 токенов / 200 мс = 200 ток/с. Без фикса промежуток чанков дал бы
    // единицы миллисекунд и TPS в тысячи — эндпоинт побеждал бы в
    // adaptive-speed из-за буферизации сети, а не из-за реальной скорости.
    const tps = (res.usage.outputTokens / (res.timing.genMs as number)) * 1000
    expect(tps).toBeLessThan(400)
  })

  it("без completion_time остаётся клиентский промежуток чанков", async () => {
    const s = await streamingServer("openai", 40, 8)
    s.enqueue({ kind: "text", text: finalReport("streamed steadily"), outputTokens: 20 })
    const client = createWorkerClient(providerFor(s, "openai"))
    const res = await client.complete({ messages: [{ role: "user", content: "hi" }] })

    expect(res.timing.genMsSource).toBe("stream")
    expect(res.timing.genMs as number).toBeGreaterThan(0)
  })

  it("мусорный completion_time игнорируется, замер не теряется", async () => {
    // 0 секунд обнулил бы знаменатель TPS: проверяем, что клиент отвергает такое
    // значение и откатывается на собственный промежуток, а не пишет genMs=0.
    const s = await streamingServer("openai", 40, 8)
    s.reportCompletionTime(0)
    s.enqueue({ kind: "text", text: finalReport("bogus server timing"), outputTokens: 20 })
    const client = createWorkerClient(providerFor(s, "openai"))
    const res = await client.complete({ messages: [{ role: "user", content: "hi" }] })

    expect(res.timing.genMsSource).toBe("stream")
    expect(res.timing.genMs as number).toBeGreaterThan(0)
  })

  it("не-SSE ответ с completion_time всё равно даёт замер скорости", async () => {
    // Раньше цельный JSON давал genMs=null и терял TPS целиком (в БД такие
    // пробы лежат с gen_ms=null), хотя провайдер время генерации сообщил.
    const s = new FakeLLMServer("openai")
    s.reportCompletionTime(0.15)
    s.enqueue({ kind: "text", text: finalReport("plain json answer"), outputTokens: 12 })
    await s.start()
    servers.push(s)

    const client = createWorkerClient(providerFor(s, "openai"))
    const res = await client.complete({ messages: [{ role: "user", content: "hi" }] })

    expect(res.timing.ttftMs).toBeNull()
    expect(res.timing.genMs).toBe(150)
    expect(res.timing.genMsSource).toBe("server")
  })
})

describe("streaming fallback (не-SSE ответ)", () => {
  it("без стрима тайминги null, текст и usage сохраняются", async () => {
    const s = new FakeLLMServer("openai") // streaming выключен -> обычный JSON
    s.enqueue({ kind: "text", text: finalReport("plain json answer"), outputTokens: 7 })
    await s.start()
    servers.push(s)

    const client = createWorkerClient(providerFor(s, "openai"))
    const res = await client.complete({ messages: [{ role: "user", content: "hi" }] })

    expect(res.text.length).toBeGreaterThan(0)
    expect(res.usage.outputTokens).toBe(7)
    expect(res.timing.ttftMs).toBeNull()
    expect(res.timing.genMs).toBeNull()
  })
})
