"use client"

/**
 * Подсказка файлового чипа при наведении: вес, расширение и оценка токенов —
 * зеркало подсказки миниатюр картинок (image-attachment.tsx), чтобы у всех
 * вложений была одинаковая «цена» на виду. Родитель обязан иметь классы
 * `group relative`.
 *
 * Оценка токенов текстового файла — a.tokens (посчитано на сервере по
 * алфавиту при загрузке), та же арифметика, что в attachmentTokens
 * (draft-tokens.ts): содержимое файла уходит в текст сообщения блоком, и
 * счётчик в шапке считает его именно так. Для старых вложений — bytes/3.
 */

import type { AgentAttachment } from "@/lib/mcp-hub/agent/types"

function formatMb(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`
}

function extOf(a: AgentAttachment): string {
  const dot = a.displayName.lastIndexOf(".")
  if (dot > 0 && dot < a.displayName.length - 1) {
    return a.displayName.slice(dot + 1).toUpperCase()
  }
  const slash = a.mime.lastIndexOf("/")
  return slash >= 0 ? a.mime.slice(slash + 1).toUpperCase() : "?"
}

/** Та же формула, что в attachmentTokens — цифры обязаны совпадать. */
export function fileTokens(a: AgentAttachment): number {
  return a.tokens ?? Math.ceil(a.bytes / 3)
}

export function FileChipTooltip({ attachment }: { attachment: AgentAttachment }) {
  return (
    <span
      className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 flex -translate-x-1/2 flex-col items-center whitespace-nowrap rounded-md border border-border/60 bg-popover px-2 py-0.5 text-center font-mono text-[10px] leading-tight text-popover-foreground opacity-0 shadow-md transition-opacity group-hover:opacity-100"
      role="tooltip"
    >
      <span>{`${formatMb(attachment.bytes)} · ${extOf(attachment)}`}</span>
      <span>{`~${fileTokens(attachment).toLocaleString("ru-RU")} ток.`}</span>
    </span>
  )
}
