import { describe, expect, it } from "vitest"
import type { ChatPage } from "@/lib/mcp-hub/agent/chat-pages"
import { mergeChatHistory } from "@/components/agent/chat-history-window"

function page(start: number, end: number, total = 173, updatedAt = 1, id = "chat"): ChatPage {
  return {
    chat: { id, projectId: "project", title: "test", createdAt: 1, updatedAt, runStatus: "idle", messages:
      Array.from({ length: end - start }, (_, index) => ({ role: "user", text: String(start + index), at: start + index })) },
    page: { start, end, total, hasOlder: start > 0, hasNewer: end < total },
  }
}

describe("continuous chat history", () => {
  it("prepends adjacent batches without duplicates or changes to the originals", () => {
    const latest = page(123, 173), older = page(73, 123)
    const result = mergeChatHistory(latest, older)!
    expect(result.chat.messages.map(message => "text" in message ? message.text : undefined)).toEqual(Array.from({ length: 100 }, (_, index) => String(index + 73)))
    expect(result.page).toEqual({ start: 73, end: 173, total: 173, hasOlder: true, hasNewer: false })
    expect(latest.chat.messages).toHaveLength(50)
    expect(older.chat.messages).toHaveLength(50)
  })
  it("handles the short first batch and stops exactly at the beginning", () => {
    const result = mergeChatHistory(page(23, 73, 73), page(0, 23, 73))!
    expect(result.chat.messages).toHaveLength(73)
    expect(result.page.hasOlder).toBe(false)
    expect(result.page.start).toBe(0)
  })
  it("keeps loaded history when new messages move the latest window", () => {
    const result = mergeChatHistory(page(125, 175, 175, 2), page(73, 173))!
    expect(result.chat.messages).toHaveLength(102)
    expect(new Set(result.chat.messages.map(message => message.at)).size).toBe(102)
    expect(result.chat.updatedAt).toBe(2)
  })
  it("discards invalid indices after deletion, same-length edits, gaps, or chat changes", () => {
    for (const latest of [page(0, 20, 20, 2), page(123, 173, 173, 2), page(224, 274, 274, 2), page(123, 173, 173, 1, "other")]) {
      expect(mergeChatHistory(latest, page(73, 173))).toBe(latest)
    }
  })
  it("prefers refreshed data in the overlapping range", () => {
    const latest = page(123, 173)
    latest.chat.messages[0] = { role: "user", text: "fresh", at: 123 }
    const message = mergeChatHistory(latest, page(73, 173))!.chat.messages[50]
    expect("text" in message ? message.text : undefined).toBe("fresh")
  })
  it("does not display cached history without the current chat response", () => {
    expect(mergeChatHistory(undefined, page(73, 173))).toBeUndefined()
  })
})
