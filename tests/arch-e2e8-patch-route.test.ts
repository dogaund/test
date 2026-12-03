/**
 * ТЗ-АРХ-4 §6.2 · E2E-8 (аудит тестов ARCH4 §2): PATCH /chats/[id] только с
 * persistResolve — одна запись на диск.
 *
 * Вынесен из arch-e2e-invariants.test.ts: vi.hoisted/vi.mock действуют на
 * ВЕСЬ файл, а не на describe — вложенные в describe моки протекали в
 * соседние тесты файла и порождали предупреждение Vitest. Здесь область
 * моков явно видна на уровне файла (границы маршрута: авторизация/wiring/
 * менеджер); транзакции и запись на диск — реальные.
 *
 * Это НЕ полная проверка цепочки HTTP → реальный хаб: она живёт в
 * integration/live-профилях (verify-scripts/README.md).
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Область моков — ВЕСЬ файл, видно явно (аудит тестов ARCH4 §2).
const mocks = vi.hoisted(() => ({ running: vi.fn() }))
vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), guardDashboardRequest: async () => null }))
vi.mock("@/lib/mcp-hub/agent/wiring", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/agent/wiring")>()), agentSession: () => ({ isRunning: mocks.running, reconcileRunStatus: () => {}, cancelEconomy: () => {} }) }))
vi.mock("@/lib/mcp-hub/hub", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/hub")>()), getHubManager: () => ({}) }))

import { createProject, createChat, getChat, persistChatToDisk, deleteChat, deleteProject } from "@/lib/mcp-hub/agent/store"
import type { AgentProject, AgentChat } from "@/lib/mcp-hub/agent/types"
import { legacyGoal, setLegacyGoal } from "./helpers/goal"

let root = ""
beforeAll(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "arch4-e2e8-")) })
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

function mkProject(): { project: AgentProject; chat: AgentChat } {
  const dir = fs.mkdtempSync(path.join(root, "proj-"))
  const project = createProject({ name: "E2E8", dir, dirWasPreexisting: false })
  const chat = createChat(project.id)
  return { project, chat }
}

describe("ТЗ-АРХ-4 §6.2 · E2E-8: PATCH { persistResolve: 'continue' } делает ровно одну запись", () => {
  it("шпион на persistChatToDisk: единственная запись — continuation-транзакция", async () => {
    mocks.running.mockReset().mockReturnValue(false)
    const { PATCH } = await import("@/app/api/agent/chats/[id]/route")
    const storeModule = await import("@/lib/mcp-hub/agent/store")
    const { project, chat } = mkProject()
    const stored = getChat(chat.id)!
    stored.persistMode = true
    setLegacyGoal(stored, { continuation: { status: "blocked", reason: "остановлено", nextAt: 0, failures: 0, stagnant: 0, stagnantModels: [], resumeAfterError: false } })
    persistChatToDisk(stored)
    const spy = vi.spyOn(storeModule, "persistChatToDisk")
    try {
      const ctx = { params: Promise.resolve({ id: chat.id }) }
      const response = await PATCH(new Request("http://localhost/chat", { method: "PATCH", body: JSON.stringify({ persistResolve: "continue" }) }), ctx)
      expect(response.status).toBe(200)
      // Ровно ОДНА запись на диск (continuation), а не user + continuation.
      expect(spy).toHaveBeenCalledTimes(1)
      const after = getChat(chat.id)!
      expect(legacyGoal(after).continuation?.status).toBe("waiting")
      expect(legacyGoal(after).persistKicks).toBe(0)
    } finally {
      spy.mockRestore()
      deleteChat(chat.id)
      deleteProject(project.id)
    }
  })
})
