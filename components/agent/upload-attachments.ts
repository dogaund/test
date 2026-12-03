"use client"

/**
 * Общая клиентская загрузка вложений: сжатие картинок + POST в upload-роут
 * чата. Используется композером и инлайн-редактором сообщения, чтобы у обоих
 * был одинаковый пайплайн (иначе редактор грузил бы несжатые фото и снова
 * ловил HTTP 413 у провайдера — см. IMAGE_COMPRESS_BYTES).
 */

import type { AgentAttachment } from "@/lib/mcp-hub/agent/types"

/**
 * Порог, с которого картинку стоит пережать перед загрузкой. Картинка уходит
 * модели как base64 (+33 % к размеру), а у провайдеров жёсткие лимиты на тело
 * запроса: живой пример — фото 1.67 МБ давало HTTP 413 «Request too large»,
 * хотя vision-модели всё равно внутренне даунскейлят до ~1–1.5 Мпикс.
 */
const IMAGE_COMPRESS_BYTES = 400 * 1024
/** Фолбэки на случай недоступности настроек хаба (сетевая ошибка /api/config). */
const FALLBACK_MAX_SIDE = 1568
const FALLBACK_JPEG_QUALITY = 0.82

/**
 * Параметры сжатия берутся из настроек хаба «Экономия токенов → Скриншоты»
 * (screenshotMaxWidth / screenshotJpegQuality) — одна настройка на скриншоты
 * браузерных тулов и картинки-вложения агента, без отдельной плитки.
 * `maxSide: null` = «Выкл»: даунскейла нет, но пережатие в JPEG по порогу
 * размера остаётся — именно оно спасает от HTTP 413.
 */
type CompressSettings = { maxSide: number | null; quality: number }

// Кэш на вкладку с TTL: загрузка вложений — редкое действие, но серия из
// нескольких файлов не должна дёргать /api/config на каждый файл.
let settingsCache: { value: CompressSettings; at: number } | null = null
const SETTINGS_TTL_MS = 30_000

async function getCompressSettings(): Promise<CompressSettings> {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.value
  let value: CompressSettings = { maxSide: FALLBACK_MAX_SIDE, quality: FALLBACK_JPEG_QUALITY }
  try {
    const res = await fetch("/api/config")
    if (res.ok) {
      const cfg = await res.json()
      // Ширина кадра трактуется как длинная сторона: скриншоты почти всегда
      // альбомные (ширина и есть длинная сторона), а портретное фото 768×1408
      // при лимите строго «по ширине» не сжалось бы вовсе.
      const maxSide =
        typeof cfg.screenshotMaxWidth === "number" && cfg.screenshotMaxWidth > 0 ? cfg.screenshotMaxWidth : null
      const quality =
        typeof cfg.screenshotJpegQuality === "number" && cfg.screenshotJpegQuality >= 30
          ? cfg.screenshotJpegQuality / 100
          : FALLBACK_JPEG_QUALITY
      value = { maxSide, quality }
    }
  } catch {
    // Настройки недоступны — работаем на фолбэках, загрузку не блокируем.
  }
  settingsCache = { value, at: Date.now() }
  return value
}

/**
 * Клиентское сжатие картинки: даунскейл до maxSide по длинной стороне
 * и пережатие в JPEG. Возвращает исходник, если файл не картинка, уже мал,
 * анимированный GIF (canvas взял бы один кадр) или результат вышел не меньше.
 * Прозрачность выкладывается на белый фон — модели альфа-канал не нужен.
 */
export async function compressImageIfNeeded(file: File): Promise<File> {
  if (!file.type.startsWith("image/") || file.type === "image/gif") return file
  const { maxSide, quality } = await getCompressSettings()
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    return file // битый/экзотический файл — пусть решает сервер
  }
  try {
    const scale = maxSide ? Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height)) : 1
    if (scale === 1 && file.size <= IMAGE_COMPRESS_BYTES) return file
    const w = Math.max(1, Math.round(bitmap.width * scale))
    const h = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement("canvas")
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext("2d")
    if (!ctx) return file
    ctx.fillStyle = "#fff"
    ctx.fillRect(0, 0, w, h)
    ctx.drawImage(bitmap, 0, 0, w, h)
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", quality))
    if (!blob || blob.size >= file.size) return file
    const name = file.name.replace(/\.[^.]+$/, "") + ".jpg"
    return new File([blob], name, { type: "image/jpeg" })
  } finally {
    bitmap.close()
  }
}

/**
 * Загружает файлы в uploads-хранилище чата (со сжатием картинок) и возвращает
 * подтверждённые сервером вложения. Ошибки отдельных файлов сообщает через
 * onError и продолжает с остальными — как вёл себя композер.
 */
export async function uploadAttachments(
  chatId: string,
  files: FileList | File[],
  onError: (message: string) => void,
): Promise<AgentAttachment[]> {
  const out: AgentAttachment[] = []
  for (const raw of Array.from(files)) {
    const file = await compressImageIfNeeded(raw)
    const form = new FormData()
    form.append("file", file)
    if (file !== raw) form.append("original", raw)
    // fetch отклоняется на обрыве сети, а не только на плохом статусе.
    // Без своего catch это уходило в unhandledRejection: скрепка гасла,
    // а пользователь не понимал, почему вложение не появилось.
    let res: Response
    try {
      res = await fetch(`/api/agent/chats/${chatId}/upload`, { method: "POST", body: form })
    } catch {
      onError(`${file.name}: не удалось отправить файл — проверьте соединение`)
      continue
    }
    const json = await res.json().catch(() => ({}))
    if (!res.ok) {
      onError(typeof json.error === "string" ? `${file.name}: ${json.error}` : `ошибка ${res.status}`)
      continue
    }
    // Один файл может дать несколько вложений (страницы PDF-скана).
    if (Array.isArray(json.attachments)) out.push(...json.attachments)
  }
  return out
}
