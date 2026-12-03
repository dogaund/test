import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { exportApplicationState, importApplicationState } from "@/lib/mcp-hub/backup-runtime"
import { inspectStateBackup, discardStateBackup } from "@/lib/mcp-hub/state-backup"
import { getHubManager, disposeHubForRestore } from "@/lib/mcp-hub/hub"
import { getDelegatePersistence } from "@/lib/mcp-hub/delegate/persistence"
import { backupBusy } from "@/lib/mcp-hub/backup-lock"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

const state = vi.hoisted(() => ({ app: "", active: false }))
vi.mock("@/lib/mcp-hub/config", async (original) => ({ ...(await original<typeof import("@/lib/mcp-hub/config")>()), configFilePath: () => `${state.app}/mcp-servers.json` }))
vi.mock("@/lib/mcp-hub/search/semantic", async (original) => ({ ...(await original<typeof import("@/lib/mcp-hub/search/semantic")>()), semanticModelDir: () => `${state.app}/semantic-model` }))
vi.mock("@/lib/mcp-hub/agent/wiring", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/agent/wiring")>()), agentSession: () => ({ hasActiveRuns: () => state.active }) }))

const previous = { home: process.env.MCP_HUB_HOME, cache: process.env.MCP_HUB_CACHE_DIR, providers: process.env.MCP_HUB_PROVIDERS_CONFIG }
let exportedDirectory = "", token = ""
beforeEach(async () => {
  state.app = await fsp.mkdtemp(path.join(os.tmpdir(), "hub-backup-runtime-")); state.active = false
  vi.spyOn(process, "cwd").mockReturnValue(state.app)
  process.env.MCP_HUB_HOME = path.join(state.app, "home")
  process.env.MCP_HUB_CACHE_DIR = path.join(state.app, "cache")
  process.env.MCP_HUB_PROVIDERS_CONFIG = path.join(state.app, "llm-providers.json")
  await fsp.mkdir(process.env.MCP_HUB_HOME)
  await fsp.writeFile(path.join(state.app, "mcp-servers.json"), JSON.stringify({ mcpServers: {} }))
  await fsp.writeFile(process.env.MCP_HUB_PROVIDERS_CONFIG, JSON.stringify({ providers: [], probes: { enabled: false } }))
  await fsp.writeFile(path.join(process.env.MCP_HUB_HOME, "settings.json"), JSON.stringify({ agentMaxIterations: 77 }))
})
afterEach(async () => {
  await disposeHubForRestore(); getDelegatePersistence().close()
  if (token) await discardStateBackup(token)
  if (exportedDirectory) await fsp.rm(exportedDirectory, { recursive: true, force: true })
  await fsp.rm(state.app, { recursive: true, force: true })
  vi.restoreAllMocks()
  for (const [name, value] of [["MCP_HUB_HOME", previous.home], ["MCP_HUB_CACHE_DIR", previous.cache], ["MCP_HUB_PROVIDERS_CONFIG", previous.providers]]) {
    if (value === undefined) delete process.env[name!]
    else process.env[name!] = value
  }
  exportedDirectory = ""; token = ""
})

it("restores live manager counters and log entries and replaces its old singleton", async () => {
  const old = getHubManager()
  old.restoreBackupRuntime({ logger: { entries: [{ id: 7, timestamp: Date.now(), level: "info", server: null, message: "saved log" }], nextId: 8 }, usage: { lowMemoryRefusals: 13 } })
  const exported = await exportApplicationState({ projectFiles: false }); exportedDirectory = exported.directory
  const inspected = await inspectStateBackup(fs.createReadStream(exported.file)); token = inspected.token
  old.restoreBackupRuntime({ logger: { entries: [], nextId: 1 }, usage: { lowMemoryRefusals: 99 } })
  await fsp.writeFile(path.join(process.env.MCP_HUB_HOME!, "settings.json"), JSON.stringify({ agentMaxIterations: 1 }))
  await importApplicationState(token)
  expect(backupBusy()).toBe(false)
  const current = getHubManager()
  expect(current).not.toBe(old)
  expect(current.exportBackupRuntime().usage.lowMemoryRefusals).toBe(13)
  expect(current.exportBackupRuntime().logger.entries.some((entry) => entry.message === "saved log")).toBe(true)
  expect(JSON.parse(await fsp.readFile(path.join(process.env.MCP_HUB_HOME!, "settings.json"), "utf8")).agentMaxIterations).toBe(77)
})

it("refuses a backup during an active chat and always releases maintenance mode", async () => {
  state.active = true
  await expect(exportApplicationState({ projectFiles: false })).rejects.toThrow("остановите ходы")
  expect(backupBusy()).toBe(false)
})

it("rejects cross-origin backup access independently of Next Proxy", async () => {
  const response = await guardDashboardRequest(new Request("http://localhost/api/backup/inspect", {
    method: "POST", headers: { origin: "https://external.invalid", "sec-fetch-site": "cross-site" },
  }))
  expect(response?.status).toBe(403)
})
