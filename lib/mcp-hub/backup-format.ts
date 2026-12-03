import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createGzip, createGunzip } from "node:zlib"
import type { BackupManifest } from "./backup-types"

const CHUNK = 512 * 1024
const MAX_LINE = 2 * 1024 * 1024
const MAX_BYTES = 50 * 1024 ** 3
const MAX_FILES = 200_000
export interface BackupSource { name: string; source?: string; data?: Buffer; mode: number; size: number; mtime?: number; directory?: boolean }

/** Always portable names: no traversal, drive paths, NTFS streams or aliases. */
export function safeBackupPath(name: string): string {
  if (typeof name !== "string" || name.length > 4096 || !name || /[\\\x00-\x1f:*?"<>|]/.test(name)) throw new Error("Недопустимый путь в резервной копии")
  const segments = name.split("/")
  if (segments.some((part) => !part || part === "." || part === ".." || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error("Недопустимый путь в резервной копии")
  }
  if (!["home", "cache", "config", "projects", "semantic"].includes(segments[0]) || segments.length < 2) throw new Error("Неизвестный раздел резервной копии")
  return segments.join("/")
}

export async function writeBackup(file: string, manifest: BackupManifest, sources: BackupSource[]): Promise<void> {
  async function* records() {
    yield JSON.stringify({ type: "manifest", manifest }) + "\n"
    let files = 0, bytes = 0
    for (const entry of sources) {
      safeBackupPath(entry.name)
      if (entry.directory) { yield JSON.stringify({ type: "directory", name: entry.name, mode: entry.mode }) + "\n"; continue }
      yield JSON.stringify({ type: "file", name: entry.name, size: entry.size, mode: entry.mode, mtime: entry.mtime }) + "\n"
      const hash = createHash("sha256")
      let written = 0
      const input = entry.data ? Readable.from([entry.data]) : fs.createReadStream(entry.source!, { highWaterMark: CHUNK })
      for await (const raw of input) {
        const buffer = Buffer.from(raw)
        for (let offset = 0; offset < buffer.length; offset += CHUNK) {
          const chunk = buffer.subarray(offset, offset + CHUNK)
          hash.update(chunk); written += chunk.length
          if (written > entry.size) throw new Error(`Файл изменился во время экспорта: ${entry.name}`)
          yield JSON.stringify({ type: "data", value: chunk.toString("base64") }) + "\n"
        }
      }
      if (written !== entry.size || (entry.source && (await fsp.stat(entry.source)).mtimeMs !== entry.mtime)) {
        throw new Error(`Файл изменился во время экспорта: ${entry.name}. Повторите экспорт после завершения записи.`)
      }
      yield JSON.stringify({ type: "file-end", sha256: hash.digest("hex") }) + "\n"
      files++; bytes += written
    }
    yield JSON.stringify({ type: "end", files, bytes }) + "\n"
  }
  await pipeline(Readable.from(records()), createGzip(), fs.createWriteStream(file, { mode: 0o600, flags: "wx" }))
}

/** Unpack into a new private staging folder only; never into live data. */
export async function readBackup(input: Readable, destination: string): Promise<BackupManifest> {
  const unzip = createGunzip()
  const pumping = pipeline(input, unzip)
  // Observe a rejected pipeline immediately while the records are consumed.
  void pumping.catch(() => {})
  let buffer = Buffer.alloc(0), manifest: BackupManifest | null = null, ended = false
  let current: { handle: fsp.FileHandle; hash: ReturnType<typeof createHash>; expected: number; bytes: number; file: string; mode: number; mtime?: number } | null = null
  const seen = new Set<string>()
  const directories: Array<{ file: string; mode: number }> = []
  let files = 0, bytes = 0, expanded = 0
  async function consume(line: Buffer) {
    if (!line.length) throw new Error("Пустая запись в резервной копии")
    if (ended) throw new Error("Данные после конца резервной копии")
    const row = JSON.parse(line.toString("utf8"))
    if (!manifest) {
      if (row.type !== "manifest" || row.manifest?.format !== "mcp-hub-backup" || row.manifest.version !== 1) throw new Error("Неподдерживаемый формат резервной копии")
      manifest = row.manifest as BackupManifest
      if (!Number.isSafeInteger(manifest.files) || manifest.files < 0 || manifest.files > MAX_FILES ||
          !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0 || manifest.bytes > MAX_BYTES) throw new Error("Недопустимый размер копии")
      return
    }
    if (row.type === "data") {
      if (!current || typeof row.value !== "string" || !row.value.length || row.value.length > Math.ceil(CHUNK / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(row.value)) throw new Error("Повреждён блок данных")
      const data = Buffer.from(row.value, "base64")
      if (data.toString("base64") !== row.value) throw new Error("Повреждён блок данных")
      current.bytes += data.length; bytes += data.length
      if (current.bytes > current.expected || bytes > manifest.bytes) throw new Error("Размер данных не соответствует манифесту")
      current.hash.update(data)
      await current.handle.writeFile(data)
      return
    }
    if (row.type === "file-end") {
      if (!current || current.bytes !== current.expected || row.sha256 !== current.hash.digest("hex")) throw new Error("Не совпала контрольная сумма файла")
      await current.handle.close()
      await fsp.chmod(current.file, current.mode & 0o777)
      if (current.mtime !== undefined) await fsp.utimes(current.file, current.mtime / 1000, current.mtime / 1000)
      current = null
      files++
      return
    }
    if (current) throw new Error("Оборван файл резервной копии")
    if (row.type === "end") {
      if (files !== manifest.files || bytes !== manifest.bytes || row.files !== files || row.bytes !== bytes) throw new Error("Копия неполна")
      ended = true
      return
    }
    if (row.type !== "file" && row.type !== "directory") throw new Error("Неизвестная запись резервной копии")
    const name = safeBackupPath(row.name)
    const key = process.platform === "win32" ? name.toLowerCase() : name
    if (seen.has(key) || seen.size >= MAX_FILES * 2) throw new Error("Повторяющийся путь или слишком много файлов")
    seen.add(key)
    const target = path.join(destination, ...name.split("/"))
    if (row.type === "directory") {
      await fsp.mkdir(target, { recursive: true, mode: 0o700 })
      directories.push({ file: target, mode: Number.isInteger(row.mode) ? row.mode & 0o777 : 0o700 })
      return
    }
    if (!Number.isSafeInteger(row.size) || row.size < 0 || row.size > MAX_BYTES || files >= manifest.files) throw new Error("Недопустимый размер файла")
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    const handle = await fsp.open(target, "wx", 0o600)
    current = { handle, hash: createHash("sha256"), expected: row.size, bytes: 0, file: target, mode: Number.isInteger(row.mode) ? row.mode : 0o600,
      mtime: Number.isFinite(row.mtime) && row.mtime >= 0 && row.mtime <= 8.64e15 ? row.mtime : undefined }
  }
  try {
    for await (const raw of unzip) {
      const chunk = Buffer.from(raw); expanded += chunk.length
      if (expanded > MAX_BYTES * 1.5 + 1024 ** 3) throw new Error("Превышен предел распаковки")
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const at = buffer.indexOf(10)
        if (at < 0) break
        if (at > MAX_LINE) throw new Error("Слишком длинная запись копии")
        await consume(buffer.subarray(0, at))
        buffer = buffer.subarray(at + 1)
      }
      if (buffer.length > MAX_LINE) throw new Error("Слишком длинная запись копии")
    }
    await pumping
    if (buffer.length || !ended || current || !manifest) throw new Error("Резервная копия оборвана")
    for (const entry of directories.reverse()) await fsp.chmod(entry.file, entry.mode)
    return manifest
  } finally {
    input.destroy(); unzip.destroy()
    // The handle can remain open only on a malformed/truncated archive.
    const pending = current as { handle: fsp.FileHandle } | null
    if (pending) await pending.handle.close().catch(() => {})
  }
}
