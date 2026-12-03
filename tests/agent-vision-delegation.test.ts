/**
 * Vision-делегация: рабочая модель без зрения получает от браузерных MCP
 * картинки, которые не может интерпретировать. Сессия прозрачно распознаёт
 * их vision-моделью пула и подменяет результат текстовым описанием:
 * - без vision + картинка + vision-модель в пуле → описание в tool-сообщении;
 * - модель С vision (full) → перехвата нет, результат как раньше;
 * - пул без vision-моделей → честная пометка, ход живёт;
 * - ошибка vision-вызова → один повтор, затем пометка; consecToolFails
 *   рабочей модели не тронут (ход не умирает).
 */

import { describe, it, expect } from "vitest"
import type { ToolCall, ToolDef, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { AgentSessionService, type AgentEvent, type EndpointLease } from "@/lib/mcp-hub/agent/session"
import { appendMessage, getChat } from "@/lib/mcp-hub/agent/store"
import type { AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import { createTestSessionService } from "./helpers/session-harness"
import { collectEvents, fakeHost, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"

type Scripted = { text?: string; toolCalls?: ToolCall[]; fail?: Error }


function mkClient(script: Scripted[]) { return scriptedClient(script) }

function mkLease(client: WorkerLLMClient, over?: Partial<EndpointLease>): EndpointLease {
  return {
    client,
    providerId: "prov",
    model: "m1",
    keyId: "k1",
    contextTokens: 100_000,
    maxOutputTokens: 4_000,
    requestTimeoutMs: 60_000,
    noteStart: () => {},
    success: () => {},
    failure: () => {},
    ...over,
  }
}

function mkHost(toolResults: Record<string, HostToolResult>) { return fakeHost(toolResults) }

const PW_SCREENSHOT: ToolDef = { name: "pw__screenshot", description: "скриншот страницы", inputSchema: { type: "object" } }

// Крошечный валидный base64 (1x1 png не обязателен — распознавание мокается).
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

const SCREENSHOT_RESULT: HostToolResult = {
  content: [
    { type: "text", text: "скриншот снят" },
    { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
  ],
  isError: false,
}

function setup(settings?: Partial<AgentProjectSettings>) {
  const { project, chat } = createTestChat({ prefix: "agent-vision-", settings })
  return { project, chat }
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 5_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

/** Скрипт рабочей модели: скриншот → финальный текст. */
const WORKER_SCRIPT: Scripted[] = [
  { toolCalls: [{ id: "s1", name: "pw__screenshot", arguments: {} }] },
  { text: "Готово." },
]

describe("vision-делегация распознавания скриншотов", () => {
  it("модель без vision + vision-модель в пуле: описание в tool-сообщении, ровно один vision-вызов", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "проверь страницу", at: Date.now() })
    const worker = mkClient(WORKER_SCRIPT)
    const visionClient = mkClient([{ text: "1) Виден заголовок и канвас. 2) Поломок нет. 3) Похоже на работающее приложение." }])
    let visionAcquires = 0
    const svc = createTestSessionService({
      host: mkHost({ pw__screenshot: SCREENSHOT_RESULT }),
      listTools: () => [PW_SCREENSHOT],
      acquire: (_role, _tokens, _forced, opts) => {
        if (opts?.requireVision) {
          visionAcquires++
          return mkLease(visionClient, { providerId: "vprov", model: "gpt-vision", vision: "full" })
        }
        return mkLease(worker, { vision: "none" })
      },
    })

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(visionAcquires).toBe(1)
    expect(visionClient.calls.length).toBe(1)
    // Vision-модель получила картинку и промпт-чеклист.
    const vMsg = visionClient.calls[0][0]
    expect(vMsg.images?.length).toBe(1)
    expect(String(vMsg.content)).toContain("скриншот веб-страницы")
    // Рабочая модель получила описание текстом в tool-сообщении.
    const after = worker.calls[1]
    const toolMsg = after.find((m) => m.role === "tool")
    expect(String(toolMsg?.content)).toContain("[визуальное описание от vprov/gpt-vision]")
    expect(String(toolMsg?.content)).toContain("работающее приложение")
    // Лента честно сообщила о чужом зрении.
    expect(events.some((e) => e.type === "note" && e.text.includes("распознан vision-моделью vprov/gpt-vision"))).toBe(true)
  })

  it("модель С vision (full): перехвата нет, vision-аренда не запрашивается", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "проверь", at: Date.now() })
    const worker = mkClient(WORKER_SCRIPT)
    let visionAcquires = 0
    const svc = createTestSessionService({
      host: mkHost({ pw__screenshot: SCREENSHOT_RESULT }),
      listTools: () => [PW_SCREENSHOT],
      acquire: (_role, _tokens, _forced, opts) => {
        if (opts?.requireVision) {
          visionAcquires++
          return null
        }
        return mkLease(worker, { vision: "full" })
      },
    })

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    expect(visionAcquires).toBe(0)
    const toolMsg = worker.calls[1].find((m) => m.role === "tool")
    expect(String(toolMsg?.content)).not.toContain("визуальное описание")
  })

  it("пул без vision-моделей: честная пометка, ход живёт до конца", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "проверь", at: Date.now() })
    const worker = mkClient(WORKER_SCRIPT)
    const svc = createTestSessionService({
      host: mkHost({ pw__screenshot: SCREENSHOT_RESULT }),
      listTools: () => [PW_SCREENSHOT],
      acquire: (_role, _tokens, _forced, opts) => (opts?.requireVision ? null : mkLease(worker, { vision: "none" })),
    })

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    const toolMsg = worker.calls[1].find((m) => m.role === "tool")
    expect(String(toolMsg?.content)).toContain("в пуле нет vision-моделей")
    expect(getChat(chat.id)!.runStatus).toBe("idle")
  })

  it("ошибка vision-вызова: один повтор через другую аренду, затем пометка; ход не умирает", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "проверь", at: Date.now() })
    const worker = mkClient(WORKER_SCRIPT)
    // Обе попытки падают: повтор должен состояться, потом честная пометка.
    let visionCalls = 0
    let visionFailures = 0
    const failingVision: WorkerLLMClient = {
      provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      async complete() {
        visionCalls++
        throw new Error("503 vision недоступен")
      },
      async probe() {
        return { ttftMs: 1, genMs: 1, outputTokens: 1 }
      },
    }
    const svc = createTestSessionService({
      host: mkHost({ pw__screenshot: SCREENSHOT_RESULT }),
      listTools: () => [PW_SCREENSHOT],
      acquire: (_role, _tokens, _forced, opts) =>
        opts?.requireVision
          ? mkLease(failingVision, { providerId: "vprov", model: "v1", vision: "full", failure: () => visionFailures++ })
          : mkLease(worker, { vision: "none" }),
    })

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    expect(visionCalls).toBe(2) // основной + один повтор
    expect(visionFailures).toBe(2) // оба сбоя ушли в откат ротации vision-модели
    const toolMsg = worker.calls[1].find((m) => m.role === "tool")
    expect(String(toolMsg?.content)).toContain("распознавание не удалось")
    // Сбой распознавания НЕ провалил инструмент рабочей модели: ход дошёл до конца.
    const saved = getChat(chat.id)!
    expect(saved.runStatus).toBe("idle")
    expect((saved.messages.at(-1) as { text: string }).text).toBe("Готово.")
  })

  it("слишком большая картинка не делегируется — пометка вместо vision-вызова", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "проверь", at: Date.now() })
    const worker = mkClient(WORKER_SCRIPT)
    let visionAcquires = 0
    const huge = "A".repeat(6_000_000) // больше MAX_VISION_IMAGE_B64
    const svc = createTestSessionService({
      host: mkHost({
        pw__screenshot: {
          content: [{ type: "image", data: huge, mimeType: "image/png" }],
          isError: false,
        },
      }),
      listTools: () => [PW_SCREENSHOT],
      acquire: (_role, _tokens, _forced, opts) => {
        if (opts?.requireVision) {
          visionAcquires++
          return mkLease(mkClient([{ text: "не должен вызываться" }]), { vision: "full" })
        }
        return mkLease(worker, { vision: "none" })
      },
    })

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    expect(visionAcquires).toBe(0)
    const toolMsg = worker.calls[1].find((m) => m.role === "tool")
    expect(String(toolMsg?.content)).toContain("слишком большое")
  })
})
