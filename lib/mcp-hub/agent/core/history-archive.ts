/**
 * ARCH7 7.3 (§2.4): append-only архив вырезанного контекста роли subagent —
 * обратимость сжатия ContextEngine (recall по id блока или подстроке).
 * Перенесён из delegate/context-manager.ts без изменений; уборка старых
 * каталогов архива (бывший delegate/archive-retention.ts) — здесь же.
 */
import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { getCacheDir } from "../../cache-dir"

/** Уборка: управляются только каталоги блоков (*.blocks); устаревшие JSONL-файлы не трогаются. */
const lastSweep = new Map<string, number>()
function sweepArchiveDirectories(base: string, active: string, now = Date.now()): void {
  if (now - (lastSweep.get(base) ?? 0) < 3600_000) return
  lastSweep.set(base, now)
  const directories: Array<{ dir: string; bytes: number; at: number }> = []
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".blocks")) continue
    const dir = path.join(base, entry.name)
    let bytes = 0
    for (const file of fs.readdirSync(dir, { withFileTypes: true })) if (file.isFile()) bytes += fs.statSync(path.join(dir, file.name)).size
    directories.push({ dir, bytes, at: fs.statSync(dir).mtimeMs })
  }
  let total = directories.reduce((n, d) => n + d.bytes, 0)
  for (const item of directories.sort((a, b) => a.at - b.at)) {
    const age = now - item.at
    if (item.dir === active || age < 24 * 3600_000) continue
    if (age < 30 * 24 * 3600_000 && total <= 512 * 1024 ** 2) continue
    fs.rmSync(item.dir, { recursive: true, force: true }); total -= item.bytes
  }
}

export interface ArchiveBlock {
  id: string
  at: number
  /** Что за содержимое: усечённый tool-результат / вырезанный блок истории. */
  kind: "tool-result" | "pruned" | "summarized"
  label: string
  text: string
}

/**
 * Append-only архив вырезанного контента с детерминированным поиском.
 *
 * БЕЗ эмбеддингов и LLM — поиск подстрокой работает всегда, в том числе когда
 * все эндпоинты в hold. Диск опционален (для тестов достаточно памяти);
 * при ошибке записи архив продолжает работать в памяти, сжатие не ломается.
 */
export class HistoryArchive {
  private blocks: ArchiveBlock[] = []
  private seq = 0
  private readonly directory: string | null
  private entries = new Map<string, { file: string; bytes: number; hash: string }>()
  private hashes = new Map<string, string>()
  private memoryBytes = 0
  private diskBytes = 0
  private lastWarningAt = 0
  private readonly memoryLimit: number
  private readonly diskLimit: number

  constructor(sessionId?: string, dir?: string, limits?: { memoryBytes?: number; diskBytes?: number }) {
    this.memoryLimit = limits?.memoryBytes ?? Infinity
    this.diskLimit = limits?.diskBytes ?? Infinity
    this.directory = null
    if (!sessionId) return
    const base = dir ?? path.join(getCacheDir(), "delegate-archive")
    try {
      this.directory = path.join(base, `${sessionId.replace(/[^\w.-]/g, "_")}.blocks`)
      fs.mkdirSync(this.directory, { recursive: true })
      for (const name of fs.readdirSync(this.directory).sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]))) {
        const match = /^block-(\d+)-([a-f0-9]{64})\.json$/.exec(name)
        if (!match) continue
        const id = `block-${match[1]}`, file = path.join(this.directory, name), bytes = fs.statSync(file).size
        this.seq = Math.max(this.seq, Number(match[1]))
        this.entries.set(id, { file, bytes, hash: match[2] })
        this.hashes.set(match[2], id); this.diskBytes += bytes
      }
      this.pruneDisk()
      fs.utimesSync(this.directory, new Date(), new Date())
      sweepArchiveDirectories(base, this.directory)
    } catch (err) { this.warn(err) }
  }

  get size(): number { return new Set([...this.entries.keys(), ...this.blocks.map(b => b.id)]).size }

  private warn(err: unknown): void {
    if (Date.now() - this.lastWarningAt < 60_000) return
    this.lastWarningAt = Date.now()
    console.warn("[HistoryArchive] storage unavailable or bounded retention reached:", err instanceof Error ? err.message : String(err))
  }

  private pruneDisk(): void {
    while (this.diskBytes > this.diskLimit && this.entries.size > 0) {
      const [id, entry] = this.entries.entries().next().value!
      fs.rmSync(entry.file, { force: true })
      this.entries.delete(id); this.hashes.delete(entry.hash); this.diskBytes -= entry.bytes
    }
  }

  put(kind: ArchiveBlock["kind"], label: string, text: string): string {
    const hash = createHash("sha256").update(JSON.stringify([kind, label, text])).digest("hex")
    const existing = this.hashes.get(hash)
    if (existing) return existing

    const id = `block-${++this.seq}`
    const block: ArchiveBlock = { id, at: Date.now(), kind, label, text }
    const json = JSON.stringify(block), bytes = Buffer.byteLength(json)
    let saved = false
    if (this.directory) {
      const file = path.join(this.directory, `${id}-${hash}.json`)
      try {
        fs.writeFileSync(file + ".tmp", json, { mode: 0o600 })
        fs.renameSync(file + ".tmp", file)
        this.entries.set(id, { file, bytes, hash }); this.diskBytes += bytes
        this.hashes.set(hash, id)
        this.pruneDisk(); saved = true
        fs.utimesSync(this.directory, new Date(), new Date())
        sweepArchiveDirectories(path.dirname(this.directory), this.directory)
      } catch (err) { throw new Error(`Источник не сохранён: ${err instanceof Error ? err.message : String(err)}`) }
    }
    this.blocks.push(block); this.memoryBytes += json.length * 2
    if (!saved) this.hashes.set(hash, id)
    while (this.memoryBytes > this.memoryLimit && this.blocks.length > 0) {
      const old = this.blocks.shift()!
      this.memoryBytes -= JSON.stringify(old).length * 2
      if (!this.entries.has(old.id)) for (const [h, key] of this.hashes) if (key === old.id) this.hashes.delete(h)
    }
    return id
  }

  get(id: string): ArchiveBlock | null {
    const cached = this.blocks.find(b => b.id === id)
    if (cached) return cached
    const entry = this.entries.get(id)
    if (!entry) return null
    try { return JSON.parse(fs.readFileSync(entry.file, "utf8")) as ArchiveBlock }
    catch (err) { this.warn(err); return null }
  }

  search(query: string, limit = 3): ArchiveBlock[] {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const ids = [...new Set([...this.entries.keys(), ...this.blocks.map(b => b.id)])].sort((a, b) => Number(b.slice(6)) - Number(a.slice(6)))
    const out: ArchiveBlock[] = []
    for (const id of ids) {
      const b = this.get(id)
      if (b && (b.text.toLowerCase().includes(q) || b.label.toLowerCase().includes(q))) out.push(b)
      if (out.length >= limit) break
    }
    return out
  }

  /**
   * Реализация инструмента `recall(blockId | query)`. Возвращает текст для
   * подстановки в хвост истории как свежий tool-результат — дальше он живёт
   * по общим правилам (усекается входным бюджетом, может быть снова запрунен).
   */
  recall(arg: string, offset = 0, limit?: number): string {
    const direct = this.get(arg.trim())
    if (direct) {
      if (limit === undefined) return `[архив ${direct.id} — ${direct.label}]\n${direct.text}`
      const end = Math.min(direct.text.length, offset + limit)
      return `[архив ${direct.id} — ${direct.label}; символы ${offset}–${end} из ${direct.text.length}; nextOffset: ${end < direct.text.length ? end : 'null'}]\n${direct.text.slice(offset,end)}`
    }
    const found = this.search(arg)
    if (found.length === 0) return `[архив: по запросу «${arg}» ничего не найдено]`
    if (limit !== undefined) {
      const chunk=Math.max(1,Math.floor(limit/found.length))
      return found.map(b=>`[архив ${b.id} — ${b.label}; полный блок: recall_context {blockId:"${b.id}",offset:0,limit:${limit}}]\n${b.text.slice(0,chunk)}`).join("\n\n")
    }
    return found.map((b) => `[архив ${b.id} — ${b.label}]\n${b.text}`).join("\n\n")
  }
}
