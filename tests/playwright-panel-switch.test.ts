import { afterEach, expect, it, vi } from "vitest"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { McpHubManager } from "@/lib/mcp-hub/hub"
import { readConfig, readSettings, writePlaywrightPanel } from "@/lib/mcp-hub/config"
import { getDelegatePersistence } from "@/lib/mcp-hub/delegate/persistence"
import type { PlaywrightPanelDriver } from "@/lib/mcp-hub/agent/playwright-panel"

const fixture = vi.hoisted(() => ({
  spawn: null as null | ((options: unknown) => InMemoryTransport),
  normalStarts: [] as unknown[], panelCalls: [] as unknown[], closes: 0,
}))
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({ StdioClientTransport: class {
  constructor(options: unknown) { return fixture.spawn!(options) }
} }))
vi.mock("@/lib/mcp-hub/system-memory", async (original) => ({ ...(await original<typeof import("@/lib/mcp-hub/system-memory")>()), availableMemoryMb: () => 16_384 }))
vi.mock("@/lib/mcp-hub/config", async (original) => {
  const actual = await original<typeof import("@/lib/mcp-hub/config")>()
  return { ...actual, readConfig: () => {
    const config = actual.readConfig()
    return { ...config, lazyStart: false, search: { ...config.search!, semanticEnabled: false }, mcpServers: {
      playwright: { ...config.mcpServers.playwright, command: "npx", args: ["-y", "@playwright/mcp@latest"], enabled: true, playwrightPanel: config.playwrightPanel?.enabled ? config.playwrightPanel : undefined },
    } }
  } }
})
vi.mock("@/lib/mcp-hub/agent/playwright-panel", async (original) => {
  const actual = await original<typeof import("@/lib/mcp-hub/agent/playwright-panel")>()
  return { ...actual, createPanelTransport: (settings: Parameters<typeof actual.createPanelTransport>[0], assert: Parameters<typeof actual.createPanelTransport>[1]) =>
    actual.createPanelTransport(settings, assert, {
      call: async (name: string, args: unknown, chatId: unknown) => {
        fixture.panelCalls.push({ name, args, chatId })
        return { content: [{ type: "text", text: "embedded-panel" }] }
      }, dispose: async () => { fixture.closes++ },
    } as unknown /* contract-cast: частичный мок/шпион: стенд реализует только используемые тестом члены */ as PlaywrightPanelDriver) }
})

let manager: McpHubManager | null = null
afterEach(async () => {
  manager?.getDelegateService().dispose()
  await manager?.dispose()
  getDelegatePersistence().close()
  manager = null
})

it("switches a running source to the panel and back without changing normal launch options", async () => {
  fixture.spawn = (options) => {
    fixture.normalStarts.push(options)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const server = new Server({ name: "normal-playwright-fixture", version: "1" }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "normal_browser", inputSchema: { type: "object" } }] }))
    server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "normal" }] }))
    void server.connect(serverTransport)
    return clientTransport
  }
  const settings = { enabled: false, cdpEndpoint: "http://127.0.0.1:9222/", hubOrigin: "http://127.0.0.1:3000" }
  writePlaywrightPanel(settings)
  manager = new McpHubManager()
  await manager.ensureInitialized()
  expect(fixture.normalStarts).toHaveLength(1)
  expect(manager.getAggregatedTools().some((tool) => tool.name === "normal_browser")).toBe(true)

  writePlaywrightPanel({ ...settings, enabled: true })
  expect(readSettings().playwrightPanel?.enabled).toBe(true)
  expect(readConfig().mcpServers.playwright.playwrightPanel?.enabled).toBe(true)
  await manager.reloadConfig()
  expect(fixture.normalStarts).toHaveLength(1)
  expect(manager.getAggregatedTools().some((tool) => tool.name === "browser_snapshot")).toBe(true)
  expect(manager.getAggregatedTools().some((tool) => tool.name === "normal_browser")).toBe(false)
  await manager.getDelegateHost().runTool("playwright__browser_snapshot", {}, undefined, { chatId: "ac_test" })
  expect(fixture.panelCalls).toContainEqual({ name: "browser_snapshot", args: {}, chatId: "ac_test" })

  writePlaywrightPanel(settings)
  await manager.reloadConfig()
  expect(fixture.closes).toBeGreaterThan(0)
  expect(fixture.normalStarts).toHaveLength(2)
  const options = fixture.normalStarts as Array<{ command: string; args: string[] }>
  expect(options[1].command).toBe(options[0].command)
  expect(options[1].args).toEqual(options[0].args)
  expect(manager.getAggregatedTools().some((tool) => tool.name === "normal_browser")).toBe(true)
})
