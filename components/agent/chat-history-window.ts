import type { ChatPage } from "@/lib/mcp-hub/agent/chat-pages"

export function mergeChatHistory(latest: ChatPage | undefined, loaded?: ChatPage): ChatPage | undefined {
  if (!latest) return undefined
  if (!loaded || loaded.chat.id !== latest.chat.id || loaded.page.start >= latest.page.start) return latest
  // Indices are invalid after truncation or a same-length edit, and gaps must never be hidden.
  if (latest.page.total < loaded.page.total || latest.page.start > loaded.page.end ||
      (latest.page.total === loaded.page.total && latest.chat.updatedAt !== loaded.chat.updatedAt)) return latest
  const prefix = loaded.chat.messages.slice(0, latest.page.start - loaded.page.start)
  const messages = [...prefix, ...latest.chat.messages]
  const end = loaded.page.start + messages.length
  const total = Math.max(latest.page.total, end)
  return {
    chat: { ...latest.chat, messages },
    page: { start: loaded.page.start, end, total, hasOlder: loaded.page.start > 0, hasNewer: end < total },
  }
}
