"use client"

import { useCallback, useLayoutEffect, useRef } from "react"
import type { RefObject } from "react"

type Anchor = { chatId: string; start: number; index?: string; offset: number; height: number; top: number }

export function useHistoryScroll({ chatId, start, hasOlder, loading, loadOlder, scrollRef, followRef }: {
  chatId: string | null
  start: number
  hasOlder: boolean
  loading: boolean
  loadOlder: () => Promise<void>
  scrollRef: RefObject<HTMLDivElement | null>
  followRef: RefObject<boolean>
}) {
  const anchor = useRef<Anchor | null>(null)
  const capture = useCallback(() => {
    const el = scrollRef.current
    if (!el || !chatId) return null
    const top = el.getBoundingClientRect().top
    const visible = Array.from(el.querySelectorAll<HTMLElement>("[data-history-index]"))
      .find(row => row.getBoundingClientRect().bottom > top)
    return { chatId, start, index: visible?.dataset.historyIndex,
      offset: visible ? visible.getBoundingClientRect().top - top : 0,
      height: el.scrollHeight, top: el.scrollTop }
  }, [chatId, start, scrollRef])

  const requestOlder = useCallback(() => {
    if (!hasOlder || loading || (anchor.current?.chatId === chatId)) return
    anchor.current = capture()
    followRef.current = false
    void loadOlder()
  }, [hasOlder, loading, chatId, capture, followRef, loadOlder])

  const onHistoryScroll = useCallback(() => {
    if (anchor.current?.chatId === chatId && anchor.current.start === start) anchor.current = capture()
    if ((scrollRef.current?.scrollTop ?? Infinity) <= 160) requestOlder()
  }, [chatId, start, capture, scrollRef, requestOlder])

  useLayoutEffect(() => {
    const saved = anchor.current
    if (!saved) return
    if (saved.chatId !== chatId) { anchor.current = null; return }
    if (start < saved.start) {
      const el = scrollRef.current
      const row = saved.index ? el?.querySelector<HTMLElement>(`[data-history-index="${saved.index}"]`) : null
      if (el) el.scrollTop = row
        ? el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset
        : saved.top + el.scrollHeight - saved.height
      anchor.current = null
    } else if (!loading) {
      anchor.current = null
    }
  }, [chatId, start, loading, scrollRef])

  return { requestOlder, onHistoryScroll }
}
