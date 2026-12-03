/**
 * Приём вложений чата: распознавание типа, декодирование текста, разбор PDF.
 *
 * Живёт отдельно от session.ts, потому что это самостоятельная задача —
 * превратить произвольный загруженный файл в то, что реально можно положить в
 * запрос к модели. Наш транспорт — OpenAI-совместимый chat/completions, где в
 * сообщении допустимы ТОЛЬКО текстовые и image-блоки. Поэтому у вложения ровно
 * два исхода: либо картинка (kind: "image"), либо текст в промпте
 * (kind: "text"). Третьего варианта нет — PDF, который нельзя свести ни к
 * тому, ни к другому, честно отклоняется.
 *
 * Тип определяется по магическим байтам, а не по расширению: расширение и
 * присланный Content-Type подделываются тривиально, а от типа зависит, уйдёт
 * файл в vision-канал или в текст.
 */

import fs from "node:fs"
import { estimateTextTokens } from "./token-estimate"
import path from "node:path"
import crypto from "node:crypto"
import { uploadsDir } from "./store"
import type { AgentAttachment } from "./types"
// Нормализация и карта картиночных MIME живут в attachments-shared: тот модуль
// не тянет node:fs и поэтому доступен ещё и клиентской истории чата.
import { IMAGE_MIME_BY_EXT } from "./attachments-shared"
import { ResourceGate } from "../resource-gate"
/** ARCH7 R8+ (в): создаётся при первом обращении — верхний уровень модуля не читает импорты. */
let pdfWorkGate: ResourceGate | null = null
const pdfWork = (): ResourceGate => pdfWorkGate ??= new ResourceGate(1, 8)

export { normalizeAttachments } from "./attachments-shared"

/** MIME текстовых вложений, которые GET-роут отдаёт браузеру как текст. */
const TEXT_MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "text/xml; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
  ".sql": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
}

/** Максимальный размер исходного файла. */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
/** Сколько текста одного файла попадает в промпт. */
export const MAX_TEXT_CHARS = 128 * 1024
/** Сколько страниц скана рендерим: 100-страничный PDF иначе выест и контекст, и деньги. */
const MAX_PDF_RENDER_PAGES = 10
/**
 * Порог «в PDF есть текстовый слой». У скана extractText возвращает пустоту или
 * единичные артефакты распознавания колонтитулов, у текстового PDF — сотни
 * символов на страницу.
 */
const MIN_PDF_CHARS_PER_PAGE = 20

/** Ошибка с причиной, понятной пользователю: роут отдаёт её текст как есть. */
class AttachmentError extends Error {}

type SniffResult =
  | { kind: "image"; mime: string; ext: string }
  | { kind: "pdf" }
  | { kind: "unknown" }

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false
  return bytes.every((b, i) => buf[offset + i] === b)
}

/**
 * Тип по магическим байтам. Расширение НЕ используется как источник истины —
 * только как способ выбрать между .jpg и .jpeg при сохранении.
 */
export function sniff(buf: Buffer): SniffResult {
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: "image", mime: "image/png", ext: ".png" }
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { kind: "image", mime: "image/jpeg", ext: ".jpg" }
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38])) return { kind: "image", mime: "image/gif", ext: ".gif" }
  // WEBP: "RIFF" .... "WEBP" — проверяем оба маркера, иначе поймаем любой RIFF (wav, avi).
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8)) {
    return { kind: "image", mime: "image/webp", ext: ".webp" }
  }
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46])) return { kind: "pdf" }
  return { kind: "unknown" }
}

/**
 * Декодирование текста. Сначала строгий UTF-8: при fatal:true декодер бросает
 * на любой невалидной последовательности, что и служит проверкой «это вообще
 * UTF-8?». Затем windows-1251 — самая частая кодировка русских legacy-файлов
 * (Node идёт с полным ICU, отдельная зависимость не нужна).
 *
 * Возвращает null, если файл бинарный: без этой проверки cp1251-декодер
 * «успешно» превратит любой .zip в килобайты кракозябр, и они уедут в промпт.
 */
export function decodeText(buf: Buffer): { text: string; origin?: "cp1251" } | null {
  let text: string
  let origin: "cp1251" | undefined
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf)
  } catch {
    try {
      text = new TextDecoder("windows-1251").decode(buf)
      origin = "cp1251"
    } catch {
      return null
    }
  }
  if (!isProbablyText(text)) return null
  return origin ? { text, origin } : { text }
}

/**
 * Эвристика «это текст, а не расшифрованный бинарь»: NUL-байт в тексте не
 * встречается, а доля управляющих символов в реальных файлах ничтожна.
 */
function isProbablyText(text: string): boolean {
  if (text.includes("\u0000")) return false
  const sample = text.slice(0, 4096)
  if (!sample) return true
  let control = 0
  for (const ch of sample) {
    const code = ch.codePointAt(0) ?? 0
    // \t \n \r — легальные, остальное из C0/C1 считаем мусором.
    if (code < 0x20 && code !== 9 && code !== 10 && code !== 13) control++
    else if (code >= 0x7f && code <= 0x9f) control++
  }
  return control / sample.length < 0.1
}

/** Усечение текста вложения с явной пометкой — молча терять хвост нельзя. */
export function clampText(text: string, limit = MAX_TEXT_CHARS): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n\n[…файл обрезан: показано ${limit} из ${text.length} символов]`
}

function randomName(ext: string): string {
  // Имя рандомизируется: два разных файла "screenshot.png" не должны затирать друг друга.
  return `${Date.now()}-${crypto.randomBytes(3).toString("hex")}${ext}`
}

function writeUpload(chatId: string, ext: string, data: Buffer | Uint8Array): string {
  const dir = uploadsDir(chatId)
  fs.mkdirSync(dir, { recursive: true })
  const name = randomName(ext)
  fs.writeFileSync(path.join(dir, name), data)
  return name
}

/** MIME для отдачи файла браузером (GET-роут). Неизвестное — как поток байт. */
export function mimeForDownload(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  return IMAGE_MIME_BY_EXT[ext] ?? TEXT_MIME_BY_EXT[ext] ?? "application/octet-stream"
}

/** Расширение для текстового вложения: сохраняем исходное, если оно знакомое. */
function textExt(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  return TEXT_MIME_BY_EXT[ext] ? ext : ".txt"
}

/**
 * PDF. Сначала пытаемся вытащить текстовый слой — это дёшево, не требует
 * нативных модулей и даёт модели точный текст вместо распознавания.
 * Если слоя нет (скан), рендерим страницы в PNG и отдаём как картинки: это
 * единственный способ показать скан модели, но он требует vision-модели.
 *
 * unpdf и pdfjs импортируются лениво: без PDF в чате тяжёлый парсер и нативный
 * canvas вообще не грузятся, а если нативный биндинг не собрался на этой
 * платформе — ошибка укажет на конкретный файл, а не уронит роут целиком.
 */
async function savePdf(chatId: string, displayName: string, buf: Buffer, signal?: AbortSignal): Promise<AgentAttachment[]> {
  signal?.throwIfAborted()
  const { extractText } = await import("unpdf")
  // pdfjs передаёт переданный ему массив в свой воркер и забирает владение:
  // после вызова byteLength становится 0. Поэтому КАЖДОМУ вызову — своя копия,
  // иначе повторное использование падает с «Cannot transfer object of
  // unsupported type», и ветка рендера сканов не работает вообще.
  const fresh = () => new Uint8Array(buf)

  let totalPages = 0
  let text = ""
  try {
    const res = await extractText(fresh(), { mergePages: true })
    totalPages = res.totalPages
    text = res.text.trim()
  } catch (err) {
    throw new AttachmentError(`не удалось прочитать PDF «${displayName}»: ${(err as Error).message}`)
  }
  signal?.throwIfAborted()
  if (!totalPages) throw new AttachmentError(`PDF «${displayName}» пустой: в нём нет страниц`)

  const hasTextLayer = text.length >= totalPages * MIN_PDF_CHARS_PER_PAGE
  if (hasTextLayer) {
    const name = writeUpload(chatId, ".txt", Buffer.from(text, "utf8"))
    return [
      {
        name,
        displayName,
        kind: "text",
        mime: "text/plain; charset=utf-8",
        bytes: Buffer.byteLength(text, "utf8"),
        tokens: estimateTextTokens(text),
        origin: "pdf-text",
        pages: totalPages,
      },
    ]
  }

  // Текстового слоя нет — это скан. Рендерим страницы в картинки.
  const { renderPageAsImage } = await import("unpdf")
  const pageCount = Math.min(totalPages, MAX_PDF_RENDER_PAGES)
  const out: AgentAttachment[] = []
  for (let page = 1; page <= pageCount; page++) {
    signal?.throwIfAborted()
    let png: ArrayBuffer
    try {
      png = await renderPageAsImage(fresh(), page, {
        scale: 2,
        canvasImport: () => import("@napi-rs/canvas"),
      })
    } catch (err) {
      throw new AttachmentError(
        `в PDF «${displayName}» нет текстового слоя (это скан), а отрисовать страницы не удалось: ${(err as Error).message}. ` +
          "Приложите файл с текстом или картинку страницы.",
      )
    }
    signal?.throwIfAborted()
    const bytes = Buffer.from(png)
    const name = writeUpload(chatId, ".png", bytes)
    out.push({
      name,
      displayName: pageCount > 1 ? `${displayName} (стр. ${page})` : displayName,
      kind: "image",
      mime: "image/png",
      bytes: bytes.byteLength,
      origin: "pdf-page",
      page,
      pages: totalPages,
    })
  }
  if (totalPages > pageCount) {
    // Пользователь должен знать, что модель увидела не весь документ.
    out[out.length - 1] = {
      ...out[out.length - 1],
      truncatedNote: `показаны первые ${pageCount} из ${totalPages} страниц`,
    }
  }
  return out
}

/**
 * Единая точка приёма файла. Возвращает массив, потому что один PDF-скан
 * превращается в несколько картинок-страниц.
 */
async function saveProcessedAttachment(
  chatId: string,
  filename: string,
  buf: Buffer,
  signal?: AbortSignal,
): Promise<AgentAttachment[]> {
  const displayName = path.basename(filename) || "файл"
  if (!buf.byteLength) throw new AttachmentError(`файл «${displayName}» пустой`)
  if (buf.byteLength > MAX_UPLOAD_BYTES) {
    throw new AttachmentError(`файл «${displayName}» больше ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} МБ`)
  }

  const kind = sniff(buf)
  if (kind.kind === "image") {
    const name = writeUpload(chatId, kind.ext, buf)
    return [{ name, displayName, kind: "image", mime: kind.mime, bytes: buf.byteLength }]
  }
  if (kind.kind === "pdf") return pdfWork().run(() => savePdf(chatId, displayName, buf, signal), signal)

  const decoded = decodeText(buf)
  if (!decoded) {
    throw new AttachmentError(
      `файл «${displayName}» не распознан: это не картинка, не PDF и не текст. ` +
        "Модель умеет читать картинки (PNG, JPEG, GIF, WEBP), PDF и текстовые файлы.",
    )
  }
  const text = clampText(decoded.text)
  const name = writeUpload(chatId, textExt(displayName), Buffer.from(text, "utf8"))
  return [
    {
      name,
      displayName,
      kind: "text",
      mime: mimeForDownload(displayName),
      bytes: Buffer.byteLength(text, "utf8"),
      tokens: estimateTextTokens(text),
      ...(decoded.origin ? { origin: decoded.origin } : {}),
    },
  ]
}

/** Preserve the original bytes once, including before browser compression. */
export async function saveAttachment(chatId: string, filename: string, buf: Buffer, signal?: AbortSignal, original?: {name: string; data: Buffer}): Promise<AgentAttachment[]> {
  if (original && original.data.length > MAX_UPLOAD_BYTES) throw new AttachmentError("Исходник больше 10 МБ")
  const attachments = await saveProcessedAttachment(chatId, filename, buf, signal)
  const source = original?.data ?? buf
  const sourceName = original?.name ?? filename
  const same = attachments.length === 1 && source.equals(buf) && attachments[0].kind === "image"
  const originalName = same ? attachments[0].name : writeUpload(chatId, path.extname(path.basename(sourceName)) || ".bin", source)
  const result = attachments.map(a => ({...a, originalName, originalBytes: source.length}))
  for (const a of result) fs.writeFileSync(path.join(uploadsDir(chatId), a.name + ".source.json"), JSON.stringify({originalName, originalBytes: source.length}), {mode: 0o600})
  return result
}

/** Only server-created sidecars can describe an original file. */
function originalMetadata(chatId: string, name: string): {originalName?: string; originalBytes?: number} {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(uploadsDir(chatId), name + ".source.json"), "utf8"))
    if (typeof meta.originalName !== "string" || path.basename(meta.originalName) !== meta.originalName) return {}
    const stat = fs.statSync(path.join(uploadsDir(chatId), meta.originalName))
    return stat.isFile() ? {originalName: meta.originalName, originalBytes: stat.size} : {}
  } catch {return {}}
}

/** Сколько вложений принимаем в одном сообщении. */
const MAX_ATTACHMENTS_PER_MESSAGE = 20

/**
 * Метаданные вложений приходят в POST /message от клиента, то есть им нельзя
 * доверять: имя нормализуем (иначе `../` уводит чтение за пределы чата), kind
 * приводим к допустимому, длину полей и количество ограничиваем. Файл при этом
 * обязан существовать в каталоге ЭТОГО чата — так подделанная запись не
 * заставит движок читать чужой файл.
 */
export function sanitizeAttachments(chatId: string, raw: unknown): AgentAttachment[] {
  if (!Array.isArray(raw)) return []
  const dir = uploadsDir(chatId)
  const out: AgentAttachment[] = []
  for (const item of raw.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
    if (!item || typeof item !== "object") continue
    const a = item as Record<string, unknown>
    const name = typeof a.name === "string" ? path.basename(a.name) : ""
    if (!name || !fs.existsSync(path.join(dir, name))) continue
    const kind = a.kind === "text" ? "text" : "image"
    const display = typeof a.displayName === "string" && a.displayName.trim() ? a.displayName.slice(0, 200) : name
    const origin =
      a.origin === "cp1251" || a.origin === "pdf-text" || a.origin === "pdf-page" ? a.origin : undefined
    out.push({
      name,
      ...originalMetadata(chatId, name),
      displayName: display,
      kind,
      mime: typeof a.mime === "string" ? a.mime.slice(0, 100) : mimeForDownload(name),
      bytes: typeof a.bytes === "number" && Number.isFinite(a.bytes) ? Math.max(0, Math.trunc(a.bytes)) : 0,
      ...(origin ? { origin } : {}),
      ...(typeof a.page === "number" && Number.isFinite(a.page) ? { page: Math.trunc(a.page) } : {}),
      ...(typeof a.pages === "number" && Number.isFinite(a.pages) ? { pages: Math.trunc(a.pages) } : {}),
      ...(typeof a.truncatedNote === "string" ? { truncatedNote: a.truncatedNote.slice(0, 200) } : {}),
    })
  }
  return out
}

/** Чтение текстового вложения с диска для сборки промпта. */
export function readTextAttachment(chatId: string, name: string): string | null {
  try {
    // Имя из истории могло прийти из URL — режем подстановку пути.
    const file = path.join(uploadsDir(chatId), path.basename(name))
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

/** Чтение картинки в base64 для vision-канала. */
export function readImageAttachment(chatId: string, name: string): string | null {
  try {
    const file = path.join(uploadsDir(chatId), path.basename(name))
    return fs.readFileSync(file).toString("base64")
  } catch {
    return null
  }
}
