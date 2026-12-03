"use client"

/**
 * Ручка изменения размера панели (перетаскивание мышью/пальцем + стрелки
 * с клавиатуры). Общая для всех разделителей рабочей области агента:
 * ширина сайдбара, ширина панели браузера, высота консоли.
 *
 * Ключевой приём — setPointerCapture: без него перетаскивание ломается,
 * как только курсор оказывается над iframe встроенного браузера (iframe
 * съедает события мыши). Захват указателя оставляет все pointermove на
 * самой ручке до отпускания кнопки.
 */

import type React from "react"
import { useCallback } from "react"
import { cn } from "@/lib/utils"

interface ResizeHandleProps {
  /** Ось: x — вертикальная ручка (ширина), y — горизонтальная (высота). */
  axis: "x" | "y"
  /** Текущий размер на момент начала перетаскивания. */
  getSize: () => number
  /** Новый размер (уже ограниченный min/max) при каждом движении. */
  onResize: (size: number) => void
  min: number
  max: number
  /**
   * Инвертировать направление: для панелей, растущих ВЛЕВО или ВВЕРХ от
   * ручки (браузер справа, консоль снизу) движение к началу координат
   * должно увеличивать размер.
   */
  invert?: boolean
  /** Подпись для скринридеров. */
  label: string
  className?: string
}

const KEY_STEP = 16

export function ResizeHandle({ axis, getSize, onResize, min, max, invert, label, className }: ResizeHandleProps) {
  const clamp = useCallback((v: number) => Math.min(max, Math.max(min, v)), [min, max])

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      // Только основная кнопка: правый клик не должен начинать перетаскивание.
      if (e.button !== 0) return
      e.preventDefault()
      const el = e.currentTarget
      // Захват может бросить NotFoundError для «мёртвого» pointerId
      // (синтетические события, экзотические устройства) — тогда просто
      // работаем без захвата: перетаскивание внутри панели всё равно живо.
      try {
        el.setPointerCapture(e.pointerId)
      } catch {
        // без захвата курсор над iframe потеряет события — приемлемая деградация
      }
      const start = axis === "x" ? e.clientX : e.clientY
      const startSize = getSize()
      const move = (ev: PointerEvent) => {
        const cur = axis === "x" ? ev.clientX : ev.clientY
        const delta = (cur - start) * (invert ? -1 : 1)
        onResize(clamp(startSize + delta))
      }
      const up = (ev: PointerEvent) => {
        el.releasePointerCapture(ev.pointerId)
        el.removeEventListener("pointermove", move)
        el.removeEventListener("pointerup", up)
        el.removeEventListener("pointercancel", up)
      }
      el.addEventListener("pointermove", move)
      el.addEventListener("pointerup", up)
      el.addEventListener("pointercancel", up)
    },
    [axis, getSize, onResize, clamp, invert],
  )

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const grow = axis === "x" ? "ArrowRight" : "ArrowDown"
      const shrink = axis === "x" ? "ArrowLeft" : "ArrowUp"
      if (e.key !== grow && e.key !== shrink) return
      e.preventDefault()
      const dir = (e.key === grow ? 1 : -1) * (invert ? -1 : 1)
      onResize(clamp(getSize() + dir * KEY_STEP))
    },
    [axis, getSize, onResize, clamp, invert],
  )

  return (
    <div
      role="separator"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-label={label}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      className={cn(
        // touch-none: без него на тач-устройствах перетаскивание борется со скроллом.
        "group relative z-10 shrink-0 touch-none select-none transition-colors",
        "hover:bg-primary/20 active:bg-primary/40 focus-visible:bg-primary/30 focus-visible:outline-none",
        axis === "x" ? "w-1 cursor-col-resize" : "h-1 cursor-row-resize",
        className,
      )}
    >
      {/* Расширенная зона попадания: сама полоска узкая, но ловить её курсором
          проще с невидимым запасом по 3px с обеих сторон. */}
      <span
        aria-hidden="true"
        className={cn("absolute", axis === "x" ? "-left-1 -right-1 inset-y-0" : "-top-1 -bottom-1 inset-x-0")}
      />
    </div>
  )
}
