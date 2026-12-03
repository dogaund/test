/**
 * ARCH7 реплей, сквозная проверка: живой ход хаба (стенд сессии, двойник
 * модели) при MCP_HUB_TRACE_MODEL_CALLS=1 пишет по одному model-call на
 * запрос, и parseTrajectory из этих событий восстанавливает РОВНО сценарий
 * модели — тот же, что реплей потом подаст обратно.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { ToolDef } from "@/lib/mcp-hub/delegate/llm-client"
import { collectUntilDone, createTestStand } from "./helpers/session-harness"
import { fakeHost, mkLease, okResult, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"
import { parseTrajectory } from "./replay/trajectory"

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }

describe("ARCH7: model-call в живом ходе → сценарий реплея", () => {
  let saved: string | undefined
  beforeEach(() => { saved = process.env.MCP_HUB_TRACE_MODEL_CALLS; process.env.MCP_HUB_TRACE_MODEL_CALLS = "1" })
  afterEach(() => { if (saved === undefined) delete process.env.MCP_HUB_TRACE_MODEL_CALLS; else process.env.MCP_HUB_TRACE_MODEL_CALLS = saved })

  it("два запроса хода → два model-call, сценарий совпадает со сценарием модели", async () => {
    const script = [
      { text: "Смотрю файл", toolCalls: [{ id: "c1", name: READ_TOOL.name, arguments: { path: "a.txt" } }] },
      { text: "Готово" },
    ]
    const { chat } = createTestChat({ prefix: "arch7-model-call-", settings: { confirmMode: "auto" }, userText: "прочитай a.txt" })
    const { svc } = createTestStand({ client: scriptedClient(script), host: fakeHost({ [READ_TOOL.name]: okResult() }), listTools: () => [READ_TOOL], leaseEach: c => mkLease(c) })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 10_000)
    const calls = events.filter(e => e.type === "model-call")
    expect(calls).toHaveLength(2)
    const t = parseTrajectory(events.map(e => JSON.stringify(e)).join("\n"))
    expect(t.source).toBe("model-call")
    expect(t.steps.map(s => ({ text: s.text, tools: s.toolCalls.map(c => [c.name, c.arguments]) }))).toEqual([
      { text: "Смотрю файл", tools: [[READ_TOOL.name, { path: "a.txt" }]] },
      { text: "Готово", tools: [] },
    ])
  })
})
