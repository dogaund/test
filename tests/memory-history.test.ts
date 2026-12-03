import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BoundedCache } from "@/lib/mcp-hub/bounded-cache"
import { ResultStore } from "@/lib/mcp-hub/result-store"
import { flushCacheWrites } from "@/lib/mcp-hub/cache-store"
import { createProject, createChat, getChat, getChatPage, listChatSummaries, persistChatToDisk, truncateMessages } from "@/lib/mcp-hub/agent/store"
import { getHubHome } from "@/lib/mcp-hub/cache-dir"
import { ScreenshotDiff } from "@/lib/mcp-hub/image-diff"
import { PNG } from "pngjs"
import { GET as toolDetail } from "@/app/api/agent/chats/[id]/tool-detail/route"

afterEach(() => vi.restoreAllMocks())
describe("bounded memory", () => {
  it("evicts least recently read data by bytes, replaces weights and refuses oversized cache values", () => {
    const cache = new BoundedCache<string, string>(3, 8, (value) => value.length)
    cache.set("a", "123"); cache.set("b", "456"); cache.get("a"); cache.set("c", "789")
    expect(cache.has("b")).toBe(false)
    expect(cache.retainedBytes).toBe(6)
    cache.set("a", "1"); expect(cache.retainedBytes).toBe(4)
    cache.set("huge", "0123456789"); expect(cache.has("huge")).toBe(false)
    let visited = 0
    for (const key of cache.keys()) { cache.get(key); if (++visited > 10) break }
    expect(visited).toBe(2)
    cache.clear(); expect(cache.retainedBytes).toBe(0)
  })

  it("reads a Unicode slice from disk after reconstructing the result store without retaining full results", () => {
    const store = new ResultStore(), text = "Привет 🌍\n".repeat(50_000)
    const id = store.store("file", text)!
    flushCacheWrites()
    const cold = new ResultStore()
    expect(cold.read(id, 101, 200)?.text).toBe(text.slice(101, 301))
    const index = fs.readFileSync(path.join(getHubHome(), "cache", "result-store-index.json"), "utf8")
    expect(index).not.toContain("Привет")
    expect(index.length).toBeLessThan(2000)
  })

  it("does not decode a compressed screenshot advertising an enormous RGBA allocation", () => {
    const bytes = Buffer.alloc(32); bytes.writeUInt32BE(0x89504e47, 0); bytes.writeUInt32BE(100_000, 16); bytes.writeUInt32BE(100_000, 20)
    const decode = vi.spyOn(PNG.sync, "read")
    new ScreenshotDiff().process("browser", "shot", "large", bytes.toString("base64"), "image/png")
    expect(decode).not.toHaveBeenCalled()
  })
})

describe("paged chat history", () => {
  function fixture() {
    const project = createProject({ name: "history", dir: os.tmpdir(), dirWasPreexisting: true })
    const chat = createChat(project.id)
    chat.messages = Array.from({ length: 137 }, (_, i) => ({ role: "user" as const, text: `message ${i}`, at: i }))
    persistChatToDisk(chat)
    return chat
  }
  it("loads the newest 50 messages and earlier pages without reading the complete chat again", () => {
    const chat = fixture(), file = path.join(getHubHome(), "agent", "chats", `${chat.id}.json`)
    const original = fs.readFileSync
    const reads = vi.spyOn(fs, "readFileSync").mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === file && fs.statSync(file).size > 4096) throw new Error("full history must not be read")
      return original(...args)
    })
    const tail = getChatPage(chat.id)!
    expect(tail.page).toMatchObject({ start: 87, end: 137, total: 137, hasOlder: true, hasNewer: false })
    expect(tail.chat.messages[0]).toMatchObject({ text: "message 87" })
    const older = getChatPage(chat.id, 50, 37)!
    expect(older.chat.messages.at(-1)).toMatchObject({ text: "message 86" })
    expect(listChatSummaries(chat.projectId).find((row) => row.id === chat.id)?.messageCount).toBe(137)
    reads.mockRestore()
    expect(getChat(chat.id)?.messages).toHaveLength(137)
  })
  it("keeps canonical history and invalidates derived pages after edits", () => {
    const chat = fixture()
    truncateMessages(chat.id, 72)
    expect(getChatPage(chat.id)?.page.total).toBe(72)
    expect(getChatPage(chat.id)?.chat.messages.at(-1)).toMatchObject({ text: "message 71" })
  })

  it("keeps large tool details out of page responses without changing the saved history", () => {
    const chat = fixture(), result = "large tool output\n".repeat(20_000)
    chat.messages.push({ role: "assistant", text: "done", at: 200, toolCalls: [{ callId: "large", name: "read", args: "{}", result, isError: false, durationMs: 1 }] })
    persistChatToDisk(chat)
    const message = getChatPage(chat.id)!.chat.messages.at(-1)
    if (message?.role !== "assistant") throw new Error("missing assistant")
    expect(message.toolCalls?.[0].result.length).toBeLessThan(1000)
    expect(message.toolCalls?.[0].detailsUrl).toContain("message=137&call=large")
    const original = getChat(chat.id)!.messages.at(-1)
    if (original?.role !== "assistant") throw new Error("missing original")
    expect(original.toolCalls?.[0].result).toBe(result)
  })

  it("reads large tool details in bounded chunks on demand", async () => {
    const chat = fixture(), result = "0123456789".repeat(10_000)
    chat.messages.push({ role: "assistant", text: "done", at: 200, toolCalls: [{ callId: "large", name: "read", args: "{}", result, isError: false, durationMs: 1 }] })
    persistChatToDisk(chat)
    const response = await toolDetail(new Request(`http://localhost/api/agent/chats/${chat.id}/tool-detail?message=137&call=large&offset=20000`), { params: Promise.resolve({ id: chat.id }) })
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.text.length).toBe(20_000)
    expect(body.nextOffset).toBe(40_000)
    expect(body.total).toBeGreaterThan(100_000)
  })
  it("replaces inline tool images with lazy URLs while keeping full originals on disk", () => {
    const chat = fixture(), data = Buffer.from("image contents").toString("base64")
    chat.messages.push({ role: "assistant", text: "screenshot", at: 200, toolCalls: [{ callId: "c", name: "shot", args: "{}", result: "ok", isError: false, durationMs: 1, images: [{ mimeType: "image/png", data }] }] })
    persistChatToDisk(chat)
    const projected = getChatPage(chat.id)!.chat.messages.at(-1)
    expect(projected?.role).toBe("assistant")
    if (projected?.role !== "assistant") throw new Error("missing assistant")
    expect(projected.toolCalls?.[0].images?.[0]).toMatchObject({ data: "", url: expect.stringContaining("/upload?name=tool-") })
    const full = getChat(chat.id)!.messages.at(-1)
    if (full?.role !== "assistant") throw new Error("missing original")
    expect(full.toolCalls?.[0].images?.[0].data).toBe(data)
  })
})
