"use client"

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import useSWR from "swr"
import type { ChatPage } from "@/lib/mcp-hub/agent/chat-pages"
import { mergeChatHistory } from "./chat-history-window"

async function fetchPage(url: string): Promise<ChatPage> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Не удалось загрузить историю (${response.status})`)
  return response.json()
}

export function useChatHistory(chatId: string | null) {
  const { data: latest, mutate, isLoading } = useSWR<ChatPage>(
    chatId ? `/api/agent/chats/${chatId}?limit=50` : null,
    fetchPage,
    { refreshInterval: value => value?.chat.runStatus === "idle" ? 10_000 : 5000 },
  )
  const { data: loaded, mutate: mutateLoaded } = useSWR<ChatPage>(
    chatId ? ["agent-loaded-history", chatId] : null, null,
  )
  const data = useMemo(() => mergeChatHistory(latest, loaded), [latest, loaded])
  const current = useRef({ chatId, data })
  useLayoutEffect(() => { current.current = { chatId, data } }, [chatId, data])
  const pending = useRef<{ chatId: string; controller: AbortController } | null>(null)
  const [loadingChat, setLoadingChat] = useState<string | null>(null)
  const [failure, setFailure] = useState<{ chatId: string; message: string } | null>(null)

  const resetHistory = useCallback(() => {
    pending.current?.controller.abort()
    pending.current = null
    setLoadingChat(null)
    setFailure(null)
    void mutateLoaded(undefined, { revalidate: false })
  }, [mutateLoaded])

  const loadOlder = useCallback(async () => {
    const snapshot = current.current.data
    if (!chatId || current.current.chatId !== chatId || !snapshot?.page.hasOlder || pending.current?.chatId === chatId) return
    pending.current?.controller.abort()
    const request = { chatId, controller: new AbortController() }
    pending.current = request
    setLoadingChat(chatId)
    setFailure(null)
    try {
      const start = Math.max(0, snapshot.page.start - 50)
      const response = await fetch(`/api/agent/chats/${chatId}?limit=${snapshot.page.start - start}&start=${start}`, {
        signal: request.controller.signal,
      })
      if (!response.ok) throw new Error(`Не удалось загрузить историю (${response.status})`)
      const previous: ChatPage = await response.json()
      if (pending.current !== request || current.current.chatId !== chatId) return
      // A page from another revision cannot safely share absolute message indices.
      if (previous.chat.updatedAt !== snapshot.chat.updatedAt || previous.page.total !== snapshot.page.total) {
        await mutate()
        return
      }
      await mutateLoaded(mergeChatHistory(snapshot, previous), { revalidate: false })
    } catch (error) {
      if (pending.current === request && current.current.chatId === chatId && !request.controller.signal.aborted) {
        setFailure({ chatId, message: error instanceof Error ? error.message : "Не удалось загрузить историю" })
      }
    } finally {
      if (pending.current === request) {
        pending.current = null
        setLoadingChat(null)
      }
    }
  }, [chatId, mutate, mutateLoaded])

  return {
    data, mutate, isLoading, loadOlder, resetHistory,
    historyLoading: loadingChat === chatId && chatId !== null,
    historyError: failure?.chatId === chatId ? failure.message : null,
  }
}
