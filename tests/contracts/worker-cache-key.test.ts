/**
 * ARCH7 §3.3 (этап 7.6b): ключ кэша префикса у запросов воркера — как у чата
 * (prompt_cache_key = chatId). Область воркера — задача (taskId, иначе id
 * сессии) с префиксом "worker:", общая для всех попыток задачи; ключи чатов
 * и воркеров не пересекаются. Неизвестным шлюзам ключ, как и раньше, не шлётся.
 */
import { describe, expect, it, vi } from "vitest"
import type { WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import { createWorkerClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"
import { WorkerSession } from "@/lib/mcp-hub/delegate/worker"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { prepareCapabilityBody } from "@/lib/mcp-hub/delegate/capabilities/runtime"
import { isWorkerCacheScope, workerCacheScope } from "@/lib/mcp-hub/defaults/cache-scope"

function workerFixture(ids: { taskId?: string; sessionId?: string }) {
  const complete = vi.fn().mockRejectedValue(new Error("стоп после первого запроса"))
  const provider = validateProvider({ id: "cache-key", protocol: "openai", baseUrl: "http://localhost:9999", model: "cache-model", capabilities: { vision: "full", toolCalling: "native", maxContextTokens: 100000, maxOutputTokens: 1000 } })!
  const client: WorkerLLMClient = { provider, complete, probe: vi.fn(), previewBody: opts => ({ messages: opts.messages.map(({ role, content }) => ({ role, content })) }) }
  const host: DelegateHost = { resolveToolDefs: () => [], runTool: vi.fn(), isScreenshotTool: () => false, storeArtifact: () => null, readArtifact: () => null, logger: { info() {}, warn() {}, error() {} } }
  const session = new WorkerSession(client, host, { request: { task: "Прочитай файл" }, contextTokens: 100000, maxOutputTokens: 1000, maxIterations: 1, autoCompressHistory: false, visionMode: "full", toolCalling: "native", signal: new AbortController().signal, ...ids })
  return { session, complete }
}

describe("область кэша воркера", () => {
  it("задача, иначе сессия; без идентификаторов — без ключа", () => {
    expect(workerCacheScope("t-1", "s-1")).toBe("worker:t-1")
    expect(workerCacheScope(undefined, "s-1")).toBe("worker:s-1")
    expect(workerCacheScope(undefined, undefined)).toBeUndefined()
    expect(isWorkerCacheScope("worker:t-1")).toBe(true)
    expect(isWorkerCacheScope("chat-1")).toBe(false)
    expect(isWorkerCacheScope(undefined)).toBe(false)
  })

  it("запрос воркера несёт cacheKey задачи", async () => {
    const { session, complete } = workerFixture({ taskId: "t-42", sessionId: "s-9" })
    await session.run().catch(() => undefined)
    expect(complete).toHaveBeenCalled()
    expect(complete.mock.calls[0]![0].cacheKey).toBe("worker:t-42")
  })

  it("без taskId и sessionId ключа нет (как до этапа)", async () => {
    const { session, complete } = workerFixture({})
    await session.run().catch(() => undefined)
    expect(complete).toHaveBeenCalled()
    expect(complete.mock.calls[0]![0].cacheKey).toBeUndefined()
  })
})

describe("prompt_cache_key воркера у OpenAI", () => {
  const openai = validateProvider({ id: "w", protocol: "openai", model: "gpt-5.5", baseUrl: "https://api.openai.com/v1", capabilities: { modelsDev: "off" }, useProxy: false })!

  it("api.openai.com получает prompt_cache_key = область задачи", () => {
    const body = createWorkerClient(openai).previewBody!({ messages: [{ role: "user", content: "task" }], cacheKey: "worker:t-1" })
    expect(body.prompt_cache_key).toBe("worker:t-1")
  })

  it("незнакомому шлюзу ключ не шлётся и для воркера", () => {
    const body: Record<string, unknown> = { messages: [] }
    prepareCapabilityBody(body, { ...openai, baseUrl: "https://proxy.invalid" }, { messages: [], cacheKey: "worker:t-1" })
    expect(body.prompt_cache_key).toBeUndefined()
  })
})
