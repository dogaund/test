import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { createInflateRaw } from "node:zlib"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"

// Аудит тестов ARCH4 (§1): каталог reports/ включён в управляемые файлы —
// прежде update-manifest ссылался на reports/arch4-negative-control.md,
// но сам протокол в пакет не попадал.
const directories = new Set(["app", "components", "lib", "hooks", "scripts", "public", "verify-scripts", "tests", "bench", "reports", ".githooks"])
const rootFiles = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json", "vitest.config.ts", "vitest.config.mts", ".gitignore", "reports/encoding-baseline.json", "next.config.mjs", "postcss.config.mjs", "eslint.config.mjs", "components.json", "proxy.ts", "instrumentation.ts", "update-manifest.json", "release-files.json", "UPDATE-WINDOWS.cmd", "update.command", "llm-providers.json", "test.md", "REPORT-TZ-ARCH4-TESTS.md", "REPORT-TZ-ARCH4-AUDIT.md", "REPORT-TZ-V39.md", "REPORT-TZ-ARCH5.md", "TZ-ARCH6.md", "BASELINE-ARCH6.md", "REPORT-TZ-ARCH6-S1.md", "REPORT-TZ-ARCH6-S2.md", "TZ-ARCH7.md", "REPORT-TZ-ARCH7-S0.md", "REPORT-TZ-ARCH7-S1.md", "REPORT-TZ-ARCH7-S2.md", "REPORT-TZ-ARCH7-S3.md", "REPORT-TZ-ARCH7-S4.md", "REPORT-TZ-ARCH7-S5.md", "REPORT-TZ-ARCH7-S6.md", "REPORT-TZ-ARCH7-S6B.md", "REPORT-ARCH7-AB.md"])
const required = ["package.json", "pnpm-lock.yaml", "app/page.tsx", "scripts/managed-launch.mjs", "update-manifest.json"]
const MAX_CODE_BYTES = 300 * 1024 * 1024
const MAX_ENTRIES = 20000

export function managedName(name) { return rootFiles.has(name) || directories.has(name.split("/")[0]) }
const managed = managedName
function validName(name) {
  return name && !name.includes("\\") && !name.includes("\0") && !name.startsWith("/") &&
    !name.replace(/\/$/, "").split("/").some(part => !part || part === ".." || part === "." || part.includes(":") || /[. ]$|[\x00-\x1f]/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
}

export async function inspectArchive(file, currentLock) {
  const handle = await fsp.open(file, "r")
  try {
    const stat = await handle.stat()
    if (stat.size < 22 || stat.size > 1024 * 1024 * 1024) throw Error("Недопустимый размер ZIP")
    const tail = Buffer.alloc(Math.min(stat.size, 65557))
    await handle.read(tail, 0, tail.length, stat.size - tail.length)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { eocd = i; break }
    }
    if (eocd < 0) throw Error("Не найден каталог ZIP")
    if (tail.readUInt16LE(eocd + 4) || tail.readUInt16LE(eocd + 6) || tail.readUInt16LE(eocd + 8) !== tail.readUInt16LE(eocd + 10)) throw Error("Многотомный ZIP не поддерживается")
    const count = tail.readUInt16LE(eocd + 10)
    const size = tail.readUInt32LE(eocd + 12)
    const offset = tail.readUInt32LE(eocd + 16)
    if (count > MAX_ENTRIES || count === 0xffff || size === 0xffffffff || offset === 0xffffffff || offset + size > stat.size || size > 8 * 1024 * 1024) throw Error("Неподдерживаемый или слишком большой каталог ZIP")
    const central = Buffer.alloc(size)
    await handle.read(central, 0, size, offset)
    let cursor = 0, total = 0
    const entries = [], names = new Set(), foldedNames = new Set()
    for (let i = 0; i < count; i++) {
      if (cursor + 46 > size || central.readUInt32LE(cursor) !== 0x02014b50) throw Error("Повреждённый каталог ZIP")
      const flags = central.readUInt16LE(cursor + 8), method = central.readUInt16LE(cursor + 10)
      const crc = central.readUInt32LE(cursor + 16), packed = central.readUInt32LE(cursor + 20), bytes = central.readUInt32LE(cursor + 24)
      const nameLen = central.readUInt16LE(cursor + 28), extraLen = central.readUInt16LE(cursor + 30), commentLen = central.readUInt16LE(cursor + 32)
      const localOffset = central.readUInt32LE(cursor + 42), mode = central.readUInt32LE(cursor + 38) >>> 16
      if (cursor + 46 + nameLen + extraLen + commentLen > size) throw Error("Повреждённое имя ZIP")
      const name = central.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8")
      cursor += 46 + nameLen + extraLen + commentLen
      if (!validName(name) || foldedNames.has(name.toLowerCase()) || (flags & 1) || ![0, 8].includes(method) || packed === 0xffffffff || bytes === 0xffffffff || localOffset === 0xffffffff || (mode & 0xf000) === 0xa000) throw Error(`Небезопасная запись ZIP: ${name}`)
      names.add(name); foldedNames.add(name.toLowerCase())
      if (!name.endsWith("/") && managed(name)) {
        if ((mode & 0xf000) && (mode & 0xf000) !== 0x8000) throw Error(`Недопустимый тип файла: ${name}`)
        total += bytes
        if (total > MAX_CODE_BYTES) throw Error("Размер исходников превышает лимит 300 МБ")
        entries.push({ name, method, crc, packed, bytes, localOffset, mode: mode & 0o111 ? 0o755 : 0o644 })
      }
    }
    if (cursor !== size || required.some(name => !names.has(name))) throw Error("Архив неполный или повреждён")
    const manifestEntry = entries.find(entry => entry.name === "update-manifest.json")
    const manifestBytes = await readEntry(handle, manifestEntry, stat.size, 8192)
    const manifest = JSON.parse(manifestBytes.toString("utf8"))
    if (manifest.format !== "mcp-hub-full-update" || manifest.version !== 1 || manifest.dataSchema !== 1 || !/^[a-zA-Z0-9._-]{1,60}$/.test(manifest.release)) throw Error("Неподдерживаемый формат или схема данных обновления")
    const lockEntry = entries.find(entry => entry.name === "pnpm-lock.yaml")
    const incomingLock = await readEntry(handle, lockEntry, stat.size, 4 * 1024 * 1024)
    if (!incomingLock.equals(currentLock)) throw Error("Изменились зависимости. Этот архив требует ручной установки; файлы приложения не заменены.")
    return { release: manifest.release, entries, codeBytes: total }
  } finally { await handle.close() }
}

let crcTable
function checksum(buffer, value = 0xffffffff) {
  crcTable ??= Array.from({ length: 256 }, (_, index) => {
    let c = index
    for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  for (const byte of buffer) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8)
  return value >>> 0
}

async function dataRange(handle, entry, archiveSize) {
  const header = Buffer.alloc(30)
  await handle.read(header, 0, 30, entry.localOffset)
  if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(8) !== entry.method) throw Error(`Повреждённый файл ZIP: ${entry.name}`)
  const localName = Buffer.alloc(header.readUInt16LE(26))
  await handle.read(localName, 0, localName.length, entry.localOffset + 30)
  if (localName.toString("utf8") !== entry.name || header.readUInt16LE(6) & 1) throw Error(`Имя в заголовке ZIP не совпадает: ${entry.name}`)
  const offset = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
  if (offset + entry.packed > archiveSize) throw Error(`Файл выходит за границу ZIP: ${entry.name}`)
  return offset
}

async function copyEntry(handle, entry, archiveSize, output) {
  const offset = await dataRange(handle, entry, archiveSize)
  let bytes = 0, crc = 0xffffffff
  const verify = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length
    if (bytes > entry.bytes) { callback(Error(`Превышен размер ${entry.name}`)); return }
    crc = checksum(chunk, crc)
    callback(null, chunk)
  } })
  if (entry.packed === 0) {
    if (entry.bytes !== 0) throw Error(`Пустые данные ZIP: ${entry.name}`)
    await fsp.writeFile(output, "", { flag: "wx" })
  } else {
    const source = fs.createReadStream(null, { fd: handle.fd, autoClose: false, start: offset, end: offset + entry.packed - 1 })
    if (entry.method === 8) await pipeline(source, createInflateRaw(), verify, fs.createWriteStream(output, { flags: "wx" }))
    else await pipeline(source, verify, fs.createWriteStream(output, { flags: "wx" }))
  }
  if (bytes !== entry.bytes || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) throw Error(`Ошибка CRC ZIP: ${entry.name}`)
}

async function readEntry(handle, entry, archiveSize, maxBytes) {
  if (!entry || entry.bytes > maxBytes) throw Error("Неверный размер служебного файла")
  const offset = await dataRange(handle, entry, archiveSize)
  if (!entry.packed) return Buffer.alloc(0)
  const chunks = [], source = fs.createReadStream(null, { fd: handle.fd, autoClose: false, start: offset, end: offset + entry.packed - 1 })
  const stream = entry.method === 8 ? source.pipe(createInflateRaw()) : source
  let length = 0, crc = 0xffffffff
  for await (const chunk of stream) { length += chunk.length; if (length > maxBytes) throw Error("Служебный файл слишком велик"); crc = checksum(chunk, crc); chunks.push(chunk) }
  if (length !== entry.bytes || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) throw Error(`Ошибка CRC: ${entry.name}`)
  return Buffer.concat(chunks)
}

export async function extractManaged(file, inspection, destination) {
  const handle = await fsp.open(file, "r")
  try {
    const size = (await handle.stat()).size
    for (const entry of inspection.entries) {
      const target = path.join(destination, ...entry.name.split("/"))
      await fsp.mkdir(path.dirname(target), { recursive: true })
      await copyEntry(handle, entry, size, target)
      await fsp.chmod(target, entry.mode)
    }
  } finally { await handle.close() }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "inspect") {
  try {
    const result = await inspectArchive(process.argv[3], await fsp.readFile(process.argv[4]))
    process.stdout.write(JSON.stringify({ release: result.release, files: result.entries.length, codeBytes: result.codeBytes }))
  } catch (error) { process.stderr.write(String(error.message)); process.exitCode = 1 }
}
