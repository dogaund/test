"use client"

/**
 * Живой вклад черновика в счётчик контекста — без сервера и без поллинга.
 *
 * Серверная оценка (/context) знает только сохранённую историю; набираемый
 * текст и прикреплённые, но не отправленные файлы для неё невидимы. Считать
 * их на сервере при каждом нажатии — сетевой запрос на символ; вместо этого
 * композер и инлайн-редактор публикуют свою дельту сюда, а ContextUsage
 * подписывается через useSyncExternalStore и прибавляет её к серверной базе.
 *
 * Это дёшево: оценка текста — один regex-проход по строке (доли мс даже на
 * длинном черновике), размеры картинок берутся один раз из загруженной
 * миниатюры и кэшируются по имени файла. Дельта редактора может быть
 * отрицательной (сообщение сократили) — итог в UI зажимается нулём.
 */

import { useSyncExternalStore } from "react"
import type { AgentAttachment } from "@/lib/mcp-hub/agent/types"
import { estimateTextTokens } from "@/lib/mcp-hub/agent/token-estimate"

/** Вклады по источникам: composer / editor. */
let drafts: Record<string, number> = {}
let sum = 0
const listeners = new Set<() => void>()

/** Публикация вклада источника; 0 или отсутствие — источник неактивен. */
export function setDraftTokens(source: "composer" | "editor" | "selection", tokens: number): void {
  if ((drafts[source] ?? 0) === tokens) return
  drafts = { ...drafts, [source]: tokens }
  sum = Object.values(drafts).reduce((a, b) => a + b, 0)
  for (const l of listeners) l()
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

/** Суммарная дельта черновиков для счётчика в шапке. */
export function useDraftTokens(): number {
  return useSyncExternalStore(subscribe, () => sum, () => 0)
}

/**
 * Та же формула, что на сервере (image-dims.ts) и в подсказке миниатюр:
 * Anthropic w×h/750, даунскейл до 1568px, потолок ~1600 — цифры обязаны
 * совпадать во всех трёх местах.
 */
function visionTokens(w: number, h: number): number {
  if (!w || !h) return 1600
  const scale = Math.min(1, 1568 / Math.max(w, h))
  return Math.min(1600, Math.ceil((w * scale * h * scale) / 750))
}

/** Кэш стоимости картинок по имени: одна загрузка миниатюры на файл. */
const imageTokenCache = new Map<string, Promise<number>>()

/**
 * Оценка токенов одного вложения. Картинка — по реальным размерам (браузер
 * декодирует заголовок из кэша HTTP: файл только что грузили для миниатюры),
 * текстовый файл — по токенам, посчитанным на сервере при загрузке по
 * алфавиту (a.tokens); для старых вложений без поля — bytes/3, консервативно
 * для кириллицы, CJK и JSON. Содержимое уйдёт в текст сообщения. Ошибка загрузки — потолок картинки: завышение безопаснее.
 */
export function attachmentTokens(chatId: string, a: AgentAttachment): Promise<number> {
  if (a.kind !== "image") return Promise.resolve(a.tokens ?? Math.ceil(a.bytes / 3))
  const key = `${chatId}/${a.name}`
  let p = imageTokenCache.get(key)
  if (!p) {
    p = new Promise<number>((resolve) => {
      const img = new Image()
      img.onload = () => resolve(visionTokens(img.naturalWidth, img.naturalHeight))
      img.onerror = () => resolve(1600)
      img.src = `/api/agent/chats/${chatId}/upload?name=${encodeURIComponent(a.name)}`
    })
    imageTokenCache.set(key, p)
  }
  return p
}

/** Текст + все вложения; удобная свёртка для эффектов композера/редактора. */
export async function draftTokens(chatId: string, text: string, attachments: AgentAttachment[]): Promise<number> {
  const images = await Promise.all(attachments.map((a) => attachmentTokens(chatId, a)))
  return estimateTextTokens(text) + images.reduce((a, b) => a + b, 0)
}
