/**
 * Часть работы с вложениями, общая для сервера и браузера.
 *
 * Отдельный файл нужен потому, что `attachments.ts` импортирует node:fs и
 * потому не может быть импортирован клиентским компонентом: история чата рисует
 * вложения в браузере и ей требуется ровно нормализация формата, без чтения
 * диска, sniff'а и парсинга PDF.
 */

import type { AgentAttachment } from "./types"

/** MIME картинок по расширению — единственные форматы, которые понимают модели. */
export const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
}

/** Последний сегмент пути без обращения к node:path (работает и в браузере). */
function baseName(name: string): string {
  const parts = name.split(/[\\/]/)
  return parts[parts.length - 1] || name
}

/** Расширение в нижнем регистре, включая точку («.png»); пустая строка — нет. */
function extName(name: string): string {
  const base = baseName(name)
  const i = base.lastIndexOf(".")
  return i > 0 ? base.slice(i).toLowerCase() : ""
}

/**
 * Единый формат вложений для остального кода. На диске уже лежат чаты, где
 * картинки записаны старым полем `images: string[]`; поднимаем их до
 * AgentAttachment здесь, чтобы дальше по коду не появилось двух параллельных
 * ветвей навсегда.
 */
export function normalizeAttachments(msg: {
  images?: string[]
  attachments?: AgentAttachment[]
}): AgentAttachment[] {
  if (msg.attachments?.length) return msg.attachments
  if (!msg.images?.length) return []
  return msg.images.map((name) => {
    const base = baseName(name)
    return {
      name: base,
      displayName: base,
      kind: "image" as const,
      mime: IMAGE_MIME_BY_EXT[extName(base)] ?? "image/png",
      bytes: 0,
    }
  })
}
