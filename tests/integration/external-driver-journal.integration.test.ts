/**
 * ARCH7 §8.2, критерий этапа 7.4: один сценарий через чат и через /api/mcp с
 * профилем trusted даёт одинаковые записи журнала вызовов конвейера.
 *
 * Оба водителя идут через ОДИН ToolCallPipeline над одним (фейковым) портом
 * хаба: чат — контекст вызова агентского чата (как DelegateHost.runTool →
 * callFromEndpoint), внешний клиент — ExternalMcpDriver с токеном trusted и
 * тем же проектом (как адаптер /api/mcp). Сравниваются записи журнала: имя
 * вызова после разбора, отпечаток аргументов после нормализации, исход.
 * Различаются только поля потребителя (consumer, chatId / session).
 *
 * Этап 7.6b (§4.2): у чата fs__read_text_file исполняет единый читатель
 * read_file_range (алиас агента), у внешнего trusted — filesystem-сервер, как до
 * этапа. Запись журнала — логический вызов (исходное имя и аргументы), поэтому
 * проекции совпадают; исполнитель агента виден в поле executedAs.
 */
import { describe, expect, it } from "vitest"
import { ToolCallPipeline } from "@/lib/mcp-hub/pipeline/pipeline"
import { recentCalls, type CallJournalEntry } from "@/lib/mcp-hub/pipeline/call-journal"
import { browserPanelContext } from "@/lib/mcp-hub/agent/browser-panel-context"
import type { PermissionRules } from "@/lib/mcp-hub/pipeline/permissions"
import { createExternalToken } from "@/lib/mcp-hub/external/tokens"
import { ExternalSessionRegistry } from "@/lib/mcp-hub/external/sessions"
import { ExternalApprovalQueue } from "@/lib/mcp-hub/external/approvals"
import { ExternalMcpDriver } from "@/lib/mcp-hub/external/driver"
import { fakeHubPort } from "../helpers/fake-hub-port"

const DIR = "/work/proj"
const RULES: PermissionRules = { deny: ["fs__read_text_file(*.env)"] }

/** Сценарий: чтения, листинг, запись, наблюдение, ошибка инструмента, call_tool, отказ правилом, дочитка. */
const SCENARIO: Array<{ name: string; args: Record<string, unknown> }> = [
  { name: "fs__read_text_file", args: { path: `${DIR}/a.ts` } },
  { name: "fs__list_directory", args: { path: DIR } },
  { name: "fs__write_file", args: { path: `${DIR}/b.ts`, content: "export const b = 1\n" } },
  { name: "fs__take_snapshot", args: {} },
  { name: "fs__fail_tool", args: {} },
  { name: "call_tool", args: { name: "fs__read_text_file", arguments: { path: `${DIR}/c.ts` } } },
  { name: "fs__read_text_file", args: { path: ".env" } },
  { name: "recall", args: { id: "r-unknown" } },
]

const projection = (entries: CallJournalEntry[]) => entries.map(({ name, argsDigest, outcome }) => ({ name, argsDigest, outcome }))

describe("водители чат и /api/mcp (trusted): одинаковый журнал вызовов", () => {
  it("один сценарий даёт одинаковые записи журнала конвейера", async () => {
    const hub = fakeHubPort()
    const pipeline = new ToolCallPipeline(hub.port)

    // Водитель чата: контекст агентского чата (projectDir, правила проекта).
    const chatId = `chat-${Date.now()}`
    for (const step of SCENARIO) {
      await browserPanelContext.run({ chatId, caller: "agent", projectDir: DIR, permissions: RULES }, () =>
        pipeline.run({ name: step.name, args: step.args, external: false, entry: "endpoint" })).catch(() => undefined)
    }
    const chat = recentCalls(500).filter(entry => entry.chatId === chatId)

    // Водитель внешнего клиента: токен trusted, тот же проект.
    const token = createExternalToken({ profile: "trusted", label: "IDE" })
    const sessions = new ExternalSessionRegistry()
    const key = `${token.id}|t:p1`
    sessions.open({ key, source: "token", tokenId: token.id, tokenLabel: token.label, access: token.profile, projectId: "p1" })
    const driver = new ExternalMcpDriver({
      callTool: (name, args, opts) => pipeline.run({ name, args, external: true, entry: "endpoint", signal: opts.signal, confirm: opts.confirm, onProgress: opts.onProgress }),
    }, sessions, new ExternalApprovalQueue())
    for (const step of SCENARIO) {
      await driver.call({ token, project: { id: "p1", dir: DIR, toolServers: [], permissions: RULES }, sessionKey: key, name: step.name, args: step.args })
    }
    const external = recentCalls(500).filter(entry => entry.session === key)

    expect(chat.every(entry => entry.consumer === "chat")).toBe(true)
    expect(external.every(entry => entry.consumer === "external")).toBe(true)
    expect(projection(external)).toEqual(projection(chat))
    // Отказ правилом deny — до журнала у обоих водителей: 7 записей из 8 шагов.
    expect(chat).toHaveLength(7)
    expect(projection(chat).map(entry => entry.outcome)).toEqual(["ok", "ok", "ok", "ok", "error", "ok", "ok"])
    expect(projection(chat)[5]!.name).toBe("fs__read_text_file")
    // 7.6b: агент читает единым читателем, внешний клиент — сервером (формат ответа прежний).
    expect(chat.map(entry => entry.executedAs)).toEqual(["read_file_range", undefined, undefined, undefined, undefined, "read_file_range", undefined])
    expect(external.every(entry => entry.executedAs === undefined)).toBe(true)
    expect(hub.native.filter(call => call.name === "read_file_range").map(call => call.args)).toEqual([{ path: `${DIR}/a.ts` }, { path: `${DIR}/c.ts` }])
    expect(hub.calls.filter(call => call.name === "read_text_file").map(call => call.arguments)).toEqual([{ path: `${DIR}/a.ts` }, { path: `${DIR}/c.ts` }])
    // Журнал внешней сессии видит и отказ (он нужен человеку в «Внешних сессиях»).
    expect(sessions.list()[0]!.calls.map(call => call.outcome)).toEqual(["ok", "ok", "ok", "ok", "error", "ok", "denied", "ok"])
  })
})
