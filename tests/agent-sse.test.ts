/**
 * Обрыв SSE-подписчика не прерывает ход: цикл доигрывается на сервере, история
 * дописывается, а поздний подписчик получает реплей буфера с начала хода.
 * Это серверная гарантия (§3 ТЗ), поэтому проверяется на движке, без HTTP.
 */

import { describe, it, expect } from "vitest"
import type { ToolCall, ToolDef, WorkerCompletion, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"
import { type AgentEvent, type EndpointLease } from "@/lib/mcp-hub/agent/session"
import { getChat } from "@/lib/mcp-hub/agent/store"
import { createTestSessionService } from "./helpers/session-harness"
import { createTestChat } from "./helpers/session-project"

function mkCompletion(text: string, toolCalls: ToolCall[] = []): WorkerCompletion {
  return { text, toolCalls, usage: { inputTokens: 5, outputTokens: 5 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
}

/** Клиент с управляемой задержкой: пока висит gate, ход «идёт». */
function mkSlowClient(gates: Array<Promise<void>>, texts: string[]): WorkerLLMClient {
  let i = 0
  return {
    provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete() {
      const idx = i++
      await (gates[idx] ?? Promise.resolve())
      const isLast = idx >= texts.length - 1
      return mkCompletion(texts[Math.min(idx, texts.length - 1)], isLast ? [] : [{ id: `c${idx}`, name: "fsx__read_file", arguments: { path: "/x" } }])
    },
    async probe() {
      return { ttftMs: 1, genMs: 1, outputTokens: 1 }
    },
  }
}

function mkLease(client: WorkerLLMClient): EndpointLease {
  return {
    client,
    providerId: "p1",
    model: "m1",
    keyId: "k1",
    contextTokens: 100_000,
    maxOutputTokens: 4_000,
    requestTimeoutMs: 60_000,
    noteStart: () => {},
    success: () => {},
    failure: () => {},
  }
}

const HOST: DelegateHost = {
  async runTool() {
    return { content: [{ type: "text", text: "содержимое" }], isError: false }
  },
  resolveToolDefs: () => [],
  isScreenshotTool: () => false,
  storeArtifact: () => "art",
  readArtifact: () => null,
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "чтение", inputSchema: { type: "object" } }

function setup() {
  return createTestChat({ prefix: "agent-sse-", name: "SSE", userText: "прочитай /x и ответь" }).chat
}

describe("обрыв SSE не прерывает ход", () => {
  it("подписчик отписался посреди хода — ход доигрывается, история полная", async () => {
    const chat = setup()
    let release2: () => void = () => {}
    const gate2 = new Promise<void>((r) => (release2 = r))
    const svc = createTestSessionService({
      host: HOST,
      listTools: () => [READ_TOOL],
      acquire: () => mkLease(mkSlowClient([Promise.resolve(), gate2], ["зову инструмент", "итоговый ответ"])),
    })

    svc.startTurn(chat.id)
    // Первый подписчик: ловит начало и «обрывает соединение».
    const got: AgentEvent[] = []
    const unsub = svc.subscribe(chat.id, (ev) => got.push(ev))
    expect(unsub).not.toBeNull()
    // Дожидаемся tool-start (цикл дошёл до инструмента) и отписываемся.
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (got.some((e) => e.type === "tool-start")) {
          clearInterval(t)
          resolve()
        }
      }, 5)
    })
    unsub!()

    // Соединение «оборвано» — отпускаем вторую итерацию, ход доигрывается сам.
    release2()
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (!svc.isRunning(chat.id)) {
          clearInterval(t)
          resolve()
        }
      }, 5)
    })

    const saved = getChat(chat.id)!
    const last = saved.messages.at(-1) as { role: string; text: string }
    expect(last.role).toBe("assistant")
    expect(last.text).toBe("итоговый ответ")
    expect(saved.runStatus).toBe("idle")
    // «Обрыв» не оставил следов ошибки в истории.
    expect(saved.messages.some((m) => m.role === "system-note" && /ошибк/i.test((m as { text: string }).text))).toBe(false)
  })

  it("поздний подписчик получает реплей с начала хода", async () => {
    const chat = setup()
    let release2: () => void = () => {}
    const gate2 = new Promise<void>((r) => (release2 = r))
    const svc = createTestSessionService({
      host: HOST,
      listTools: () => [READ_TOOL],
      acquire: () => mkLease(mkSlowClient([Promise.resolve(), gate2], ["шаг", "финал"])),
    })
    svc.startTurn(chat.id)

    // Ждём, пока ход продвинется (tool-end уже в буфере), НЕ подписываясь.
    await new Promise((r) => setTimeout(r, 50))

    // Поздний подписчик — как переоткрытая вкладка.
    const events: AgentEvent[] = []
    const unsub = svc.subscribe(chat.id, (ev) => events.push(ev))
    expect(unsub).not.toBeNull()
    // Реплей: события, случившиеся ДО подписки, пришли немедленно.
    expect(events.some((e) => e.type === "turn-start")).toBe(true)
    expect(events.some((e) => e.type === "tool-start")).toBe(true)

    release2()
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (events.some((e) => e.type === "done")) {
          clearInterval(t)
          resolve()
        }
      }, 5)
    })
    unsub!()
    const last = getChat(chat.id)!.messages.at(-1) as { text: string }
    expect(last.text).toBe("финал")
  })
})
