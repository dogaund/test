/**
 * Пагинация вместо потери данных при обрезке (ТЗ п.1).
 *
 * Раньше «хвост» обрезанного результата терялся навсегда: чтобы получить его,
 * агент был вынужден перевызывать инструмент целиком — двойная оплата и лишний
 * поход в дочерний процесс. Теперь ПОЛНЫЙ результат кладётся сюда под коротким
 * id, а в ответ отдаётся только первый кусок + маркер с указателем
 * `recall {id, offset}`. Так обрезка перестаёт быть потерей: остаток
 * забирается по требованию из памяти (мгновенно, без повторного вызова тула).
 *
 * Хранилище персистится на диск (~/.mcp-hub/cache/), поэтому указатели
 * переживают рестарт/HMR-пересоздание синглтона хаба в пределах TTL.
 */

import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { cacheDir, loadCacheFile } from "./cache-store"
import { getHubHome } from "./cache-dir"

/** Имя файла персистентного хранилища (в ~/.mcp-hub/cache/). */
const STORE_FILE = "result-store.json"
/** Сколько живёт сохранённый полный результат — дольше сессии наблюдения, но не вечно. */
const STORE_TTL_MS = 30 * 60 * 1000
/** Не держим бесконечно много результатов: LRU по времени вставки. */
const MAX_ENTRIES = 40
/** Единичный результат крупнее этого не кладём (защита диска/памяти): указатель бесполезен. */
const MAX_STORED_CHARS = 4_000_000
/** Размер куска, выдаваемого read_result по умолчанию. */
export const DEFAULT_READ_CHUNK = 20_000
/** Жёсткий потолок одного куска read_result. */
const MAX_READ_CHUNK = 100_000

interface StoredResult {
  /** "<server>__<tool>" — для человекочитаемого маркера. */
  tool: string
  text: string
  at: number
}

export interface ReadChunk {
  tool: string
  text: string
  offset: number
  /** Смещение следующего куска или null, если это конец. */
  nextOffset: number | null
  total: number
}

interface ResultMeta { tool: string; at: number; length: number; chatId?: string }
const INDEX_FILE = "result-store-index.json"
const MAX_DISK_BYTES = 128 * 1024 ** 2

export class ResultStore {
  private entries = new Map<string, ResultMeta>()
  private directory = path.join(cacheDir(), "results")
  constructor() {
    const saved = loadCacheFile<Array<[string, ResultMeta]>>(INDEX_FILE)
    if (Array.isArray(saved)) for (const [id, meta] of saved) {
      if (/^[a-f0-9]{8}$/.test(id) && meta && Number.isSafeInteger(meta.length) && meta.length >= 0 && (meta.chatId !== undefined || meta.length <= MAX_STORED_CHARS) && typeof meta.tool === "string" && Number.isFinite(meta.at) && (meta.chatId === undefined || typeof meta.chatId === 'string' && /^[a-z0-9_-]+$/i.test(meta.chatId))) this.entries.set(id, meta)
    }
    // Migrate small legacy caches once; never retain their text in the index.
    if (!saved) {
      const legacy = loadCacheFile<Array<[string, StoredResult]>>(STORE_FILE)
      if (Array.isArray(legacy)) for (const [id, value] of legacy) {
        if (/^[a-f0-9]{8}$/.test(id) && value && typeof value.text === "string" && value.text.length <= MAX_STORED_CHARS && Date.now() - value.at <= STORE_TTL_MS) {
          try {
            fs.mkdirSync(this.directory, { recursive: true })
            fs.writeFileSync(this.file(id), value.text, { encoding: "utf16le", mode: 0o600 })
            this.entries.set(id, { tool: value.tool, at: value.at, length: value.text.length })
          } catch { /* a cache on a read-only disk is optional */ }
        }
      }
    }
    this.evict(); this.persist()
  }
  private file(id: string, chatId = this.entries.get(id)?.chatId) {
    return path.join(chatId ? path.join(getHubHome(), "agent", "uploads", chatId, ".results") : this.directory, `${id}.txt`)
  }
  store(tool: string, text: string, chatId?: string): string | null {
    if (!chatId && text.length > MAX_STORED_CHARS || chatId !== undefined && !/^[a-z0-9_-]+$/i.test(chatId)) return null
    let id: string
    do { id = randomBytes(4).toString("hex") } while (this.entries.has(id))
    try {
      const file = this.file(id, chatId)
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      fs.writeFileSync(file, text, { encoding: "utf16le", mode: 0o600, flag: "wx" })
    } catch { return null }
    this.entries.set(id, { tool, at: Date.now(), length: text.length, ...(chatId ? { chatId } : {}) })
    this.evict(); this.persist()
    return id
  }
  read(id: string, offset = 0, limit = DEFAULT_READ_CHUNK, chatId?: string): ReadChunk | null {
    const meta = this.entries.get(id)
    if (!meta || meta.chatId && meta.chatId !== chatId) return null
    if (!meta.chatId && Date.now() - meta.at > STORE_TTL_MS) { this.remove(id); this.persist(); return null }
    const from = Math.max(0, Math.min(Math.floor(offset) || 0, meta.length))
    const size = Math.min(meta.length - from, Math.max(1, Math.min(Math.floor(limit) || DEFAULT_READ_CHUNK, MAX_READ_CHUNK)))
    let handle: number | undefined
    try {
      handle = fs.openSync(this.file(id), "r")
      const buffer = Buffer.alloc(size * 2)
      let read = 0
      while (read < buffer.length) {
        const count = fs.readSync(handle, buffer, read, buffer.length - read, from * 2 + read)
        if (!count) throw new Error("Incomplete result")
        read += count
      }
      const text = buffer.toString("utf16le"), end = from + text.length
      return { tool: meta.tool, text, offset: from, nextOffset: end < meta.length ? end : null, total: meta.length }
    } catch { this.remove(id); this.persist(); return null }
    finally { if (handle !== undefined) fs.closeSync(handle) }
  }
  /** ARCH7 7.6b: весь сохранённый текст (куски по MAX_READ_CHUNK) — для поиска recall {id, pattern}. */
  readAll(id: string, chatId?: string): { tool: string; text: string } | null {
    const parts: string[] = []
    let offset = 0
    let tool = ""
    for (;;) {
      const chunk = this.read(id, offset, MAX_READ_CHUNK, chatId)
      if (!chunk) return parts.length ? { tool, text: parts.join("") } : null
      tool = chunk.tool
      parts.push(chunk.text)
      if (chunk.nextOffset === null) return { tool, text: parts.join("") }
      offset = chunk.nextOffset
    }
  }
  private remove(id: string) {
    const file = this.file(id)
    this.entries.delete(id)
    try { fs.rmSync(file, { force: true }) } catch { /* best effort cache cleanup */ }
  }
  private evict() {
    const now = Date.now()
    for (const [id, value] of this.entries) if (value.chatId ? !fs.existsSync(this.file(id)) : now - value.at > STORE_TTL_MS) this.remove(id)
    const transient = [...this.entries].filter(([, value]) => !value.chatId)
    let bytes = transient.reduce((sum, [, entry]) => sum + entry.length * 2, 0)
    while (transient.length > MAX_ENTRIES || bytes > MAX_DISK_BYTES) {
      const [id, meta] = transient.shift()!
      bytes -= meta.length * 2; this.remove(id)
    }
    // A crash before index persistence can leave unindexed files behind.
    try { for (const name of fs.readdirSync(this.directory)) {
      const id = name.replace(/\.txt$/, "")
      if (/^[a-f0-9]{8}\.txt$/.test(name) && !this.entries.has(id) && now - fs.statSync(path.join(this.directory, name)).mtimeMs > STORE_TTL_MS) fs.rmSync(path.join(this.directory, name), { force: true })
    } } catch { /* optional cache */ }
  }
  private persist() {
    try {
      fs.mkdirSync(cacheDir(), { recursive: true })
      const file = path.join(cacheDir(), INDEX_FILE)
      fs.writeFileSync(file + ".tmp", JSON.stringify([...this.entries.entries()]), { mode: 0o600 })
      fs.renameSync(file + ".tmp", file)
    } catch { /* cache persistence is optional */ }
  }
}

/**
 * Маркер-указатель для обрезанного текстового блока: показывает, сколько символов
 * отдано, сколько всего, и как забрать остаток одним вызовом recall.
 */
export function paginationNotice(id: string, shown: number, total: number, invalidJson: boolean): string {
  return (
    `\n\n[Обрезано хабом: показано ${shown.toLocaleString("ru-RU")} из ${total.toLocaleString("ru-RU")} символов.` +
    (invalidJson ? " Внимание: JSON усечён и НЕ является валидным." : "") +
    ` Полный результат сохранён: в чате — до удаления чата, вне чата — временно. Продолжение: recall {id:"${id}", offset:${shown}}.]`
  )
}

/**
 * Маркер для блока, полностью вытесненного лимитом (бюджет исчерпан предыдущими
 * блоками): сам текст не показан, но целиком доступен через recall.
 */
export function paginationOmitted(id: string, total: number): string {
  return (
    `[Блок результата (${total.toLocaleString("ru-RU")} символов) не показан из-за лимита размера, но сохранён хабом целиком. ` +
    `Забрать: recall {id:"${id}", offset:0}.]`
  )
}

/**
 * Обрезает текст по границе строки под бюджет (для читаемого «первого куска»).
 * Возвращает префикс не длиннее budget, снапнутый к ближайшему переводу строки,
 * если тот достаточно близко к концу бюджета.
 */
export function snapHead(text: string, budget: number): string {
  if (text.length <= budget) return text
  let head = text.slice(0, budget)
  const nl = head.lastIndexOf("\n")
  if (nl > budget * 0.8) head = head.slice(0, nl)
  return head
}

/**
 * ARCH7 §3.4 п.1 (этап 7.6b): фрагмент сохранённого результата по подстроке —
 * строки с исходными номерами (как recall {id, pattern} у сессии), не больше
 * `limit` совпадений; поиск без учёта регистра.
 */
export function recallPatternText(text: string, pattern: string, limit = 40): string {
  const needle = pattern.toLowerCase()
  const lines = text.split("\n")
  const hits: string[] = []
  let total = 0
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index]!.toLowerCase().includes(needle)) continue
    total++
    if (hits.length < limit) hits.push(`${String(index + 1).padStart(5)}  ${lines[index]!.length > 500 ? `${lines[index]!.slice(0, 500)}…` : lines[index]}`)
  }
  if (!total) return `[Совпадений с «${pattern}» нет (строк в результате: ${lines.length}).]`
  return `${hits.join("\n")}\n\n[Совпадений с «${pattern}»: ${total}${total > hits.length ? `, показаны первые ${hits.length} — уточните pattern` : ""}; строк в результате: ${lines.length}.]`
}
