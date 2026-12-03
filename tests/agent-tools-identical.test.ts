import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** ТЗ(12) 1.1: выдача инструментов агенту не зависит от режима экономии. */

const LONG = "Long original description. ".repeat(20)
const SCHEMA = { type: "object", properties: { path: { type: "string", description: "Very long parameter description. ".repeat(10) } }, required: ["path"], additionalProperties: false, $schema: "x" }

function attachFakeServer(manager: unknown, name: string, tools: string[]) {
  const servers = (manager as { servers: Map<string, unknown> }).servers
  servers.set(name, {
    state: {
      name, status: "connected", config: { command: "noop", args: [] },
      tools: tools.map((t) => ({ name: t, description: LONG, inputSchema: SCHEMA })),
      lastError: null, connectedAt: Date.now(), lastCheckedAt: Date.now(), retryCount: 0, autoRestarts: 0, consecutiveFailures: 0, lazyPending: false,
    },
    client: { callTool: async () => ({ content: [] }) },
    retryTimer: null, stabilityTimer: null, downSinceConnect: false,
  })
}

let tmpDir: string
let prev: string | undefined
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-agent-tools-"))
  // ТЗ-5: изоляция через MCP_HUB_HOME (MCP_HUB_HOME кодом не читался —
  // тесты молча видели реальные настройки проекта). agent-compact-tools теперь
  // в дефолте и сознательно меняет контракт A.1 — фиксируем список БЕЗ него.
  prev = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
  fs.writeFileSync(path.join(tmpDir, "settings.json"), JSON.stringify({ bashEnabled: true, experiments: ["bash-filter", "loop-guard", "lazy-tools", "ingest-normalization"] }))
})
afterEach(() => {
  if (prev === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prev
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

async function setup() {
  const { getHubManager } = await import("@/lib/mcp-hub/hub")
  const manager = getHubManager()
  attachFakeServer(manager, "filesystem", ["read_file", "custom_tool", "hidden_tool"])
  manager.setToolSettings("filesystem", { disabledTools: ["hidden_tool"] })
  return manager
}

describe("выдача инструментов агенту", () => {
  it("побайтно одинакова в Q и E (параметр economy не влияет)", async () => {
    const manager = await setup()
    const q = JSON.stringify(manager.getExposedTools(false, true))
    const e = JSON.stringify(manager.getExposedTools(true, true))
    expect(e).toBe(q)
  })

  it("без кураторского описания уходит заводское, схема не меняется", async () => {
    const manager = await setup()
    const tool = manager.getExposedTools(true, true).find((t) => t.name.endsWith("__custom_tool"))
    expect(tool?.description).toBe(LONG)
    expect(tool?.inputSchema).toEqual(SCHEMA)
  })

  it("кураторское описание применяется, оверрайд пользователя главнее", async () => {
    const manager = await setup()
    const read = () => manager.getExposedTools(false, true).find((t) => t.name.endsWith("__read_file"))?.description
    expect(read()).toMatch(/Read ENTIRE file/)
    manager.setToolOverride("filesystem", "read_file", { description: "Мой текст" })
    expect(read()).toBe("Мой текст")
  })

  it("выключенные инструменты не выдаются", async () => {
    const manager = await setup()
    expect(manager.getExposedTools(true, true).some((t) => t.name.endsWith("__hidden_tool"))).toBe(false)
  })
})
