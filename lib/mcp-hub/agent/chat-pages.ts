import fs from "node:fs"
import { readChatManifest, readChatSlice } from "./chat-storage"
import path from "node:path"
import { createHash } from "node:crypto"
import { getHubHome } from "../cache-dir"
import type { AgentChat, AgentMessage } from "./types"
import { migrateChatGoal } from "./core/goal/migrate"

const PAGE_SIZE = 50
interface PageIndex { version: 1; signature: string; total: number; hashes: string[]; chat: Omit<AgentChat, "messages"> }
export interface ChatPageInfo { start: number; end: number; total: number; hasOlder: boolean; hasNewer: boolean }
export interface ChatPage { chat: AgentChat; page: ChatPageInfo }
function paths(id: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Некорректный id чата")
  const root = path.join(getHubHome(), "agent")
  return { source: path.join(root, "chats", `${id}.json`), pages: path.join(root, "history-pages", id), uploads: path.join(root, "uploads", id) }
}
function signature(file: string) { const stat = fs.statSync(file); return `${stat.size}:${stat.mtimeMs}` }
function read<T>(file: string): T | null { try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return null } }
function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file + ".tmp", text, { mode: 0o600 }); fs.renameSync(file + ".tmp", file)
}
export function externalizeToolImages(id: string, images: Array<{ mimeType: string; data: string; url?: string }>) {
  return images.map((image) => {
    if (!image.data || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.mimeType)) return image
    const name = `tool-${createHash("sha256").update(image.data).digest("hex")}.${image.mimeType === "image/jpeg" ? "jpg" : image.mimeType.split("/")[1]}`
    const file = path.join(paths(id).uploads, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (!fs.existsSync(file)) fs.writeFileSync(file, Buffer.from(image.data, "base64"), { mode: 0o600 })
    return { mimeType: image.mimeType, data: "", url: `/api/agent/chats/${id}/upload?name=${name}` }
  })
}
function projectMessage(id: string, message: AgentMessage, messageIndex: number): AgentMessage {
  if (message.role === 'assistant' && message.protocolMessages) { const {protocolMessages, ...visible}=message; void protocolMessages; message=visible }
  if (message.role !== "assistant" || !message.toolCalls?.length) return message
  return { ...message, toolCalls: message.toolCalls.map((call) => {
    const large = call.args.length + call.result.length + (call.fileDiff?.length ?? 0) > 4000
    return { ...call,
      ...(large ? { args: call.args.slice(0, 256), result: call.result.slice(0, 512), fileDiff: call.fileDiff?.slice(0, 256), detailsUrl: `/api/agent/chats/${id}/tool-detail?message=${messageIndex}&call=${encodeURIComponent(call.callId)}` } : {}),
      images: call.images ? externalizeToolImages(id, call.images) : undefined,
    }
  }) }
}
/** Derived pages contain no inline screenshots. The original history is untouched. */
export function writeChatPages(chat: AgentChat): PageIndex {
  const p = paths(chat.id), saved = read<PageIndex>(path.join(p.pages, "index.json"))
  const previous = saved?.version === 1 ? saved : null
  const hashes: string[] = []
  for (let start = 0; start < chat.messages.length; start += PAGE_SIZE) {
    const index = start / PAGE_SIZE
    const slice = chat.messages.slice(start, start + PAGE_SIZE)
    const hash = createHash("sha1").update(JSON.stringify(slice)).digest("hex")
    hashes.push(hash)
    if (previous?.hashes?.[index] !== hash || !fs.existsSync(path.join(p.pages, `${index}.json`))) write(path.join(p.pages, `${index}.json`), JSON.stringify(slice.map((message, offset) => projectMessage(chat.id, message, start + offset))))
  }
  const { messages, ...meta } = chat
  void messages
  const result: PageIndex = { version: 1, signature: signature(p.source), total: chat.messages.length, hashes, chat: meta }
  write(path.join(p.pages, "index.json"), JSON.stringify(result))
  for (let index = hashes.length; index < (previous?.hashes?.length ?? 0); index++) fs.rmSync(path.join(p.pages, `${index}.json`), { force: true })
  return result
}
export function chatPageIndex(id: string, loadFull: () => AgentChat | null): PageIndex | null {
  const p = paths(id)
  const manifest = readChatManifest(p.source)
  if (manifest) {
    const { storageVersion, messageBlocks, messageCount, ...chat } = manifest
    void storageVersion
    return { version: 1, signature: signature(p.source), total: messageCount, hashes: messageBlocks, chat }
  }
  try {
    const index = read<PageIndex>(path.join(p.pages, "index.json"))
    if (index?.version === 1 && index.signature === signature(p.source) && Array.isArray(index.hashes) && index.chat?.id === id) return { ...index, chat: migrateChatGoal(index.chat) }
  } catch { return null }
  const full = loadFull()
  if (!full) return null
  return writeChatPages(full)
}
export function readChatPage(id: string, loadFull: () => AgentChat | null, limit = PAGE_SIZE, requestedStart?: number): ChatPage | null {
  const manifest = readChatManifest(paths(id).source)
  if (manifest) {
    const { storageVersion, messageBlocks, messageCount: total, ...meta } = manifest
    void storageVersion; void messageBlocks
    const size = Math.min(100, Math.max(1, Math.floor(limit) || PAGE_SIZE))
    const start = requestedStart === undefined ? Math.max(0, total - size) : Math.max(0, Math.min(Math.floor(requestedStart) || 0, Math.max(0, total - 1)))
    const end = Math.min(total, start + size)
    const messages = readChatSlice(paths(id).source, manifest, start, end).map((m, i) => projectMessage(id, m, start + i))
    return { chat: { ...meta, messages }, page: { start, end, total, hasOlder: start > 0, hasNewer: end < total } }
  }
  const index = chatPageIndex(id, loadFull)
  if (!index) return null
  const size = Math.min(100, Math.max(1, Math.floor(limit) || PAGE_SIZE))
  const start = requestedStart === undefined ? Math.max(0, index.total - size) : Math.max(0, Math.min(Math.floor(requestedStart) || 0, Math.max(0, index.total - 1)))
  const end = Math.min(index.total, start + size), messages: AgentMessage[] = []
  for (let offset = start; offset < end;) {
    const number = Math.floor(offset / PAGE_SIZE), page = read<AgentMessage[]>(path.join(paths(id).pages, `${number}.json`))
    if (!Array.isArray(page)) {
      const full = loadFull()
      if (!full) return null
      fs.rmSync(path.join(paths(id).pages, "index.json"), { force: true })
      writeChatPages(full)
      return { chat: { ...full, messages: full.messages.slice(start, end).map((message, offset) => projectMessage(id, message, start + offset)) }, page: { start, end, total: full.messages.length, hasOlder: start > 0, hasNewer: end < full.messages.length } }
    }
    const count = Math.min(end - offset, PAGE_SIZE - offset % PAGE_SIZE)
    messages.push(...page.slice(offset % PAGE_SIZE, offset % PAGE_SIZE + count)); offset += count
  }
  return { chat: { ...index.chat, messages }, page: { start, end, total: index.total, hasOlder: start > 0, hasNewer: end < index.total } }
}
export function removeChatPages(id: string) { fs.rmSync(paths(id).pages, { recursive: true, force: true }) }
