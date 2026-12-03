import fs from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import type { AgentChat, AgentMessage } from "./types"
import { migrateChatGoal, needsGoalMigration } from "./core/goal/migrate"
interface StoredChat extends Omit<AgentChat, "messages"> {
  storageVersion: 2
  messageBlocks: string[]
  messageCount: number
}
const BLOCK_SIZE = 50
function atomic(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally { fs.rmSync(tmp, { force: true }) }
}
function read(file: string): AgentChat | StoredChat | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    throw err
  }
}
function blockPath(file: string, hash: string): string {
  if (!/^[a-f0-9]{64}$/.test(hash ?? "")) throw new Error("Invalid chat block")
  return path.join(file + ".blocks", hash + ".json")
}
/** Однократный бэкап манифеста с легаси-полями цели (≤ v41) — `<файл>.v41.bak`. */
/** Файл → mtime НАШЕЙ последней записи (новый формат): повторно не перечитываем.
 *  Внешняя запись (восстановление резервной копии) меняет mtime — проверка повторяется. */
const writtenByUs = new Map<string, string>()
const stampOf = (file: string) => { try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}` } catch { return "" } }
function backupLegacyManifest(file: string): void {
  if (writtenByUs.get(file) === stampOf(file)) return
  const backup = `${file}.v41.bak`
  if (fs.existsSync(backup)) return
  let raw: unknown
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")) } catch { return }
  if (raw && typeof raw === "object" && needsGoalMigration(raw)) fs.copyFileSync(file, backup)
}
export function readChatData(file: string): AgentChat | null {
  const raw = read(file)
  if (!raw) return null
  // ARCH6 §3.6: формат цели v41 → v42 сворачивается при чтении (одна запись chat.goal).
  if (!("storageVersion" in raw)) return migrateChatGoal(raw)
  const { storageVersion, messageBlocks, messageCount, ...meta } = migrateChatGoal(raw)
  if (storageVersion !== 2 || !Array.isArray(messageBlocks)) throw new Error("Unsupported chat storage")
  const messages: AgentMessage[] = []
  for (const hash of messageBlocks) {
    const block = JSON.parse(fs.readFileSync(blockPath(file, hash), "utf8"))
    if (!Array.isArray(block)) throw new Error("Invalid chat messages")
    messages.push(...block)
  }
  if (messages.length !== messageCount) throw new Error("Incomplete chat history")
  return { ...meta, messages }
}
export function writeChatData(file: string, chat: AgentChat): void {
  chat.messages.forEach((message,index)=>{
    if(message.id)return
    message.legacySourceOrigin ??= createHash('sha256').update(JSON.stringify({...message,at:undefined,index})).digest('hex')
    message.id=randomUUID()
  })
  const dir = file + ".blocks"
  fs.mkdirSync(dir, { recursive: true })
  const hashes: string[] = []
  for (let start = 0; start < chat.messages.length; start += BLOCK_SIZE) {
    const block = chat.messages.slice(start, start + BLOCK_SIZE)
    const hash = createHash("sha256").update(JSON.stringify(block)).digest("hex")
    hashes.push(hash)
    const target = blockPath(file, hash)
    if (!fs.existsSync(target)) atomic(target, block)
  }
  const { messages, ...meta } = chat
  // ARCH6 §3.6: перед ПЕРВОЙ записью в формате v42 исходный манифест v41 сохраняется рядом.
  backupLegacyManifest(file)
  // Immutable blocks first, manifest last: a failed commit preserves the previous history.
  atomic(file, { ...meta, storageVersion: 2, messageBlocks: hashes, messageCount: messages.length })
  writtenByUs.set(file, stampOf(file))
  const live = new Set(hashes.map(hash => hash + ".json"))
  for (const name of fs.readdirSync(dir)) {
    if (!live.has(name) && /^[a-f0-9]{64}\.json$/.test(name)) {
      const target = path.join(dir, name)
      try { if (Date.now() - fs.statSync(target).mtimeMs > 24 * 3600_000) fs.rmSync(target) } catch { /* next save retries GC */ }
    }
  }
}
export function removeChatData(file: string): void {
  fs.rmSync(file, { force: true }); fs.rmSync(file + ".blocks", { recursive: true, force: true })
}
export function readChatManifest(file: string): StoredChat | null {
  const raw = read(file)
  return raw && "storageVersion" in raw && raw.storageVersion === 2 ? migrateChatGoal(raw) : null
}
export function readChatSlice(file: string, manifest: StoredChat, start: number, end: number): AgentMessage[] {
  const result: AgentMessage[] = []
  for (let offset = start; offset < end;) {
    const index = Math.floor(offset / BLOCK_SIZE), hash = manifest.messageBlocks[index]
    const block = JSON.parse(fs.readFileSync(blockPath(file, hash), "utf8")) as AgentMessage[]
    const count = Math.min(end - offset, BLOCK_SIZE - offset % BLOCK_SIZE)
    if (!Array.isArray(block) || block.length < offset % BLOCK_SIZE + count) throw new Error("Incomplete chat block")
    result.push(...block.slice(offset % BLOCK_SIZE, offset % BLOCK_SIZE + count)); offset += count
  }
  return result
}
