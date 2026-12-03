import { afterEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { NextRequest } from "next/server"
vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), guardDashboardRequest: async () => null }))
const running = vi.hoisted(() => ({ value: false }))
vi.mock("@/lib/mcp-hub/agent/wiring", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/agent/wiring")>()), agentSession: () => ({ isRunning: () => running.value }) }))
import { createChat, createProject, deleteMessages, getChat, getChatPage, persistChatToDisk } from "@/lib/mcp-hub/agent/store"
import { DELETE } from "@/app/api/agent/chats/[id]/messages/route"
import type { MessageDeleteMode } from "@/lib/mcp-hub/agent/types"
import { legacyGoal, setLegacyGoal } from "./helpers/goal"

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
function fixture(size = 6) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-delete-")); dirs.push(dir)
  const project = createProject({ name: "delete", dir, dirWasPreexisting: true })
  const chat = createChat(project.id)
  chat.messages = Array.from({ length: size }, (_, i) => i % 2 ? { role: "assistant" as const, text: String(i), at: i + 1 } : { role: "user" as const, text: String(i), at: i + 1 })
  persistChatToDisk(chat); return chat
}
async function remove(id: string, params: string) {
  return DELETE(new NextRequest(`http://localhost/api/agent/chats/${id}/messages?${params}`), { params: Promise.resolve({ id }) })
}
describe("chat deletion ranges", () => {
  it.each([
    ["current", ["0", "1", "3", "4", "5"]],
    ["following", ["0", "1"]],
    ["previous", ["3", "4", "5"]],
  ] as Array<[MessageDeleteMode, string[]]>)("deletes %s relative to the selected message inclusively", (mode, expected) => {
    const chat = fixture()
    deleteMessages(chat.id, 2, mode)
    expect(getChat(chat.id)!.messages.map(message => "text" in message ? message.text : "")).toEqual(expected)
  })
  it("removes only an assistant message and its embedded tool records", () => {
    const chat = fixture()
    chat.messages[1] = { role: "assistant", text: "1", at: 2, toolCalls: [{ callId: "call", name: "read", args: "{}", result: "result", durationMs: 1, isError: false }] }
    persistChatToDisk(chat); deleteMessages(chat.id, 1, "current")
    expect(getChat(chat.id)!.messages).toHaveLength(5)
    expect(getChat(chat.id)!.messages[1]).toMatchObject({ role: "user", text: "2" })
  })
  it("operates on the full history across page boundaries", () => {
    const chat = fixture(150)
    expect(getChatPage(chat.id)!.page.start).toBe(100)
    deleteMessages(chat.id, 120, "previous")
    expect(getChatPage(chat.id)!.page.total).toBe(29)
    expect(getChat(chat.id)!.messages[0]).toMatchObject({ text: "121" })
  })
  it("can clear the entire prefix and stops scheduled continuation", () => {
    const chat = fixture()
    chat.persistMode = true
    setLegacyGoal(chat, { continuation: { status: "waiting", reason: "retry", nextAt: Date.now(), failures: 0 } })
    persistChatToDisk(chat); deleteMessages(chat.id, 5, "previous")
    expect(getChat(chat.id)!.messages).toEqual([])
    expect(legacyGoal(getChat(chat.id)).continuation?.status).toBe("stopped")
  })
  it("keeps the legacy tail-delete API and regeneration behavior", async () => {
    const chat = fixture()
    expect((await remove(chat.id, "index=2&compact=1")).status).toBe(200)
    expect(getChat(chat.id)!.messages).toHaveLength(2)
    const other = fixture()
    expect((await remove(other.id, "index=3&regenerate=1")).status).toBe(200)
    expect(getChat(other.id)!.messages).toHaveLength(3)
  })
  it("rejects a stale page so a repeated click cannot delete the next message", async () => {
    const chat = fixture()
    const previous = chat.updatedAt
    chat.updatedAt += 1000
    // Persist a visibly newer revision without depending on the clock's granularity.
    const now = vi.spyOn(Date, "now").mockReturnValue(previous + 1000)
    persistChatToDisk(chat); now.mockRestore()
    expect((await remove(chat.id, `index=2&mode=current&expectedUpdatedAt=${previous}`)).status).toBe(409)
    expect(getChat(chat.id)!.messages).toHaveLength(6)
  })
  it("does not mutate while the agent is running or for invalid indices and modes", async () => {
    const chat = fixture(); running.value = true
    try { expect((await remove(chat.id, "index=2&mode=current")).status).toBe(409) } finally { running.value = false }
    for (const params of ["mode=current", "index=-1", "index=1.1", "index=999", "index=2&mode=all"]) expect((await remove(chat.id, params)).status).toBe(400)
    expect(getChat(chat.id)!.messages).toHaveLength(6)
  })
})
