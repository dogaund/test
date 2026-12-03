"use client"

/**
 * Миниатюра картинки-вложения в композере: при наведении — подсказка с
 * разрешением, размером и расширением; по клику — полноэкранный предпросмотр.
 *
 * Разрешение берётся из naturalWidth/Height уже загруженной миниатюры (это
 * тот же файл, отдельный запрос не нужен). Предпросмотр — свой лёгкий оверлей
 * через портал: диалог-компонента в components/ui нет, а тянуть radix ради
 * одной картинки незачем. Escape и клик мимо картинки закрывают.
 */

import { useCallback, useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { X } from "lucide-react"
import type { AgentAttachment } from "@/lib/mcp-hub/agent/types"

/** Размер в МБ; для мелочи — КБ, чтобы не показывать бессмысленное «0.00 МБ». */
function formatMb(bytes: number): string {
  const mb = bytes / 1024 / 1024
  if (mb < 0.1) return `${Math.max(1, Math.round(bytes / 1024))} КБ`
  return `${mb.toFixed(2)} МБ`
}

/** Расширение из имени файла; для сгенерированных страниц PDF — из mime. */
function extOf(a: AgentAttachment): string {
  const dot = a.displayName.lastIndexOf(".")
  if (dot > 0 && dot < a.displayName.length - 1) {
    return a.displayName.slice(dot + 1).toUpperCase()
  }
  const slash = a.mime.lastIndexOf("/")
  return slash >= 0 ? a.mime.slice(slash + 1).toUpperCase() : "?"
}

/**
 * Оценка vision-токенов по формуле Anthropic: (w×h)/750, где стороны заранее
 * ограничены провайдерским даунскейлом до 1568px по длинной. Это оценка, а не
 * точный счёт (~ в подсказке): у OpenAI тайлы 512px, у Gemini свои патчи —
 * но порядок величины у всех совпадает, а точной цифры «для всех моделей»
 * не существует. Cap ~1600 ток. — потолок Anthropic на одну картинку.
 */
function estimateVisionTokens(w: number, h: number): number {
  const scale = Math.min(1, 1568 / Math.max(w, h))
  return Math.min(1600, Math.ceil((w * scale * h * scale) / 750))
}

/** Форматирование числа токенов: 1234 → «1 234 ток.». */
function formatTokens(n: number): string {
  return `~${n.toLocaleString("ru-RU")} ток.`
}

export function ImageAttachment({
  attachment,
  src,
  onRemove,
  thumbClassName,
}: {
  attachment: AgentAttachment
  src: string
  /** Кнопка удаления — только в композере; в истории сообщений её нет. */
  onRemove?: () => void
  /** Классы миниатюры: композер — квадрат 64px, история — до 256px высотой. */
  thumbClassName?: string
}) {
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null)
  const [preview, setPreview] = useState(false)

  const close = useCallback(() => setPreview(false), [])
  useEffect(() => {
    if (!preview) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [preview, close])

  // Метрики файла и оценка токенов — отдельными строками подсказки: одной
  // строкой она выходила шире миниатюры и клипалась правым краем ленты
  // (пузыри сообщений прижаты вправо, центрированной подсказке некуда расти).
  const fileInfo = [dims ? `${dims.w}×${dims.h}` : null, formatMb(attachment.bytes), extOf(attachment)]
    .filter(Boolean)
    .join(" · ")
  const tokenInfo = dims ? formatTokens(estimateVisionTokens(dims.w, dims.h)) : null
  const info = tokenInfo ? `${fileInfo} · ${tokenInfo}` : fileInfo

  return (
    <div className="group relative">
      <button
        type="button"
        onClick={() => setPreview(true)}
        className="block cursor-zoom-in rounded-md focus-visible:outline-2 focus-visible:outline-ring"
        aria-label={`предпросмотр ${attachment.displayName}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src || "/placeholder.svg"}
          alt={attachment.displayName}
          onLoad={(e) => {
            const img = e.currentTarget
            setDims({ w: img.naturalWidth, h: img.naturalHeight })
          }}
          className={thumbClassName ?? "h-16 w-16 rounded-md border border-border/60 object-cover"}
        />
        {/* Подсказка при наведении: метрики файла и оценка токенов двумя
            строками — иначе она шире миниатюры и клипается краем ленты.
            bottom-full вместо фиксированного -top-7: высота теперь две строки.
            pointer-events-none — чтобы не мигала, перехватывая own hover. */}
        <span
          className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 flex -translate-x-1/2 flex-col items-center whitespace-nowrap rounded-md border border-border/60 bg-popover px-2 py-0.5 text-center font-mono text-[10px] leading-tight text-popover-foreground opacity-0 shadow-md transition-opacity group-hover:opacity-100"
          role="tooltip"
        >
          <span>{fileInfo}</span>
          {tokenInfo && <span>{tokenInfo}</span>}
        </span>
      </button>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          className="absolute -right-1.5 -top-1.5 z-10 rounded-full bg-destructive p-0.5 text-destructive-foreground"
          aria-label={`убрать ${attachment.displayName}`}
        >
          <X className="h-3 w-3" />
        </button>
      )}

      {preview &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
            onClick={close}
            role="dialog"
            aria-modal="true"
            aria-label={attachment.displayName}
          >
            <div className="flex max-h-full max-w-full flex-col items-center gap-2" onClick={(e) => e.stopPropagation()}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={src || "/placeholder.svg"}
                alt={attachment.displayName}
                className="max-h-[80vh] max-w-full rounded-lg object-contain"
              />
              <p className="font-mono text-xs text-muted-foreground">
                {attachment.displayName} · {info}
              </p>
            </div>
            <button
              type="button"
              onClick={close}
              className="absolute right-4 top-4 rounded-full bg-secondary p-2 text-secondary-foreground transition-colors hover:bg-secondary/80"
              aria-label="закрыть предпросмотр"
            >
              <X className="h-4 w-4" />
            </button>
          </div>,
          document.body,
        )}
    </div>
  )
}
