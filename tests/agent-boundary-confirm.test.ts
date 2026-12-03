/**
 * Авто-допуск вызовов в границах настроек (разрешённые директории и сайты):
 * - withinBoundaries=true → подтверждение НЕ показывается, инструмент выполняется;
 * - withinBoundaries=false → подтверждение показывается (контрольный сценарий);
 * - exec-инструменты фильтрует сам withinBoundaries в wiring (classifyToolDanger);
 * - без deps.withinBoundaries поведение прежнее — подтверждение показывается.
 *
 * Логика: хаб на исполнении прогоняет те же guard-проверки (findDisallowedPath /
 * findDisallowedOrigin в callTool) и жёстко блокирует нарушения, поэтому карточка
 * подтверждения для вызова в границах лишь дублирует защиту.
 */

import { describe, it, expect } from "vitest"
import type { ToolCall, ToolDef } from "@/lib/mcp-hub/delegate/llm-client"
import { AgentSessionService, type AgentEvent } from "@/lib/mcp-hub/agent/session"
import { getChat } from "@/lib/mcp-hub/agent/store"
import type { AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import { createTestStand } from "./helpers/session-harness"
import { fakeHost, mkLease, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"

type Scripted = { text?: string; toolCalls?: ToolCall[] }


function mkClient(script: Scripted[]) { return scriptedClient(script) }


function mkHost() { return fakeHost({}, { fallback: { content: [{ type: "text", text: "ок" }], isError: false } }) }

const WRITE_TOOL: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }

function setup(settings?: Partial<AgentProjectSettings>) {
  const { project, chat } = createTestChat({ prefix: "agent-bound-", settings, userText: "запиши файл" })
  return { project, chat }
}

const WRITE_CALL: ToolCall = {
  id: "c1",
  name: "fsx__write_file",
  arguments: { path: "/tmp/proj/index.html", content: "<html/>" },
}

function mkService(withinBoundaries?: (name: string, args: unknown, desc?: string) => boolean) {
  return createTestStand({ client: mkClient([{ toolCalls: [WRITE_CALL] }, { text: "готово" }]), host: mkHost(), listTools: () => [WRITE_TOOL], leaseEach: mkLease, deps: { ...(withinBoundaries ? { withinBoundaries } : {}) } })
}

function collect(svc: AgentSessionService, chatId: string, stopOn: AgentEvent["type"][], timeoutMs = 3_000): Promise<AgentEvent[]> {
  return new Promise((resolve, reject) => {
    const events: AgentEvent[] = []
    const timer = setTimeout(
      () => reject(new Error(`не дождались ${stopOn.join("/")}: ${JSON.stringify(events.map((e) => e.type))}`)),
      timeoutMs,
    )
    const unsub = svc.subscribe(chatId, (ev) => {
      events.push(ev)
      if (stopOn.includes(ev.type)) {
        clearTimeout(timer)
        unsub?.()
        resolve(events)
      }
    })
    if (!unsub) {
      clearTimeout(timer)
      reject(new Error("подписка не удалась"))
    }
  })
}

describe("авто-допуск вызовов в границах разрешённых директорий и сайтов", () => {
  it("withinBoundaries=true: подтверждение не показывается, инструмент выполняется", async () => {
    const { chat } = setup({ confirmMode: "dangerous" })
    const checked: Array<{ name: string; args: unknown }> = []
    const { svc, host } = mkService((name, args) => {
      checked.push({ name, args })
      return true
    })

    svc.startTurn(chat.id)
    const events = await collect(svc, chat.id, ["done"])

    expect(events.some((e) => e.type === "confirm-request")).toBe(false)
    expect(host.ran).toContain("fsx__write_file")
    // Проверка границ реально вызывалась и получила настоящие аргументы.
    expect(checked.some((c) => c.name === "fsx__write_file")).toBe(true)
  })

  it("withinBoundaries=false: подтверждение показывается как раньше", async () => {
    const { chat } = setup({ confirmMode: "dangerous" })
    const { svc, host } = mkService(() => false)

    svc.startTurn(chat.id)
    const events = await collect(svc, chat.id, ["confirm-request"])

    expect(events.some((e) => e.type === "confirm-request")).toBe(true)
    expect(host.ran).not.toContain("fsx__write_file")
    // Добиваем ход, чтобы не оставить его висеть.
    svc.resolveConfirm(chat.id, "c1", false)
    await collect(svc, chat.id, ["done"])
  })

  it("без deps.withinBoundaries поведение прежнее: подтверждение показывается", async () => {
    const { chat } = setup({ confirmMode: "dangerous" })
    const { svc } = mkService()

    svc.startTurn(chat.id)
    const events = await collect(svc, chat.id, ["confirm-request"])

    expect(events.some((e) => e.type === "confirm-request")).toBe(true)
    svc.resolveConfirm(chat.id, "c1", false)
    await collect(svc, chat.id, ["done"])
  })

  it("режим all тоже уважает границы: в границах — без подтверждения", async () => {
    const { chat } = setup({ confirmMode: "all" })
    const { svc, host } = mkService(() => true)

    svc.startTurn(chat.id)
    const events = await collect(svc, chat.id, ["done"])

    expect(events.some((e) => e.type === "confirm-request")).toBe(false)
    expect(host.ran).toContain("fsx__write_file")
  })

  it("статус чата после авто-допуска — обычный ход, не awaiting-confirm", async () => {
    const { chat } = setup({ confirmMode: "dangerous" })
    const { svc } = mkService(() => true)

    svc.startTurn(chat.id)
    await collect(svc, chat.id, ["done"])

    expect(getChat(chat.id)!.runStatus).not.toBe("awaiting-confirm")
  })
})
