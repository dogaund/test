"use client"
import type { MessageDeleteMode } from "@/lib/mcp-hub/agent/types"
import type { RequestSelection } from "@/lib/mcp-hub/agent/request-preview"

/**
 * Клиентское состояние одного чата агента: история + живой SSE-стрим хода.
 *
 * История приходит из /api/agent/chats/[id] (SWR), живой ход — отдельным
 * слоем поверх: события SSE копятся в streamParts и при событии done
 * сбрасываются, а история перечитывается (сервер уже записал финальное
 * сообщение). Так нет двойного источника правды: завершённые ходы всегда
 * рендерятся из истории, идущий — только из стрима.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useChatHistory } from "./use-chat-history"
import type { ChatPage } from "@/lib/mcp-hub/agent/chat-pages"
import { requestChatStop } from "./chat-run-control"
import type { AgentAttachment, AgentTask } from "@/lib/mcp-hub/agent/types"

/** Часть идущего хода для рендера по мере поступления. */
export type StreamPart =
  | { kind: "text"; text: string; preview?: boolean }
  | { kind: "thinking"; text: string }
  | {
      kind: "tool"
      callId: string
      name: string
      args: string
      status: "running" | "ok" | "error"
      result?: string
      durationMs?: number
      fileDiff?: string
      images?: Array<{ mimeType: string; data: string; url?: string }>
      visionPath?: "self" | "delegated" | "dropped"
      visionModel?: string
    }
  | { kind: "confirm"; callId: string; toolName: string; args: string; diffPreview?: string }
  | { kind: "question"; callId: string; question: string; options: string[] }
  | { kind: "note"; text: string }

interface SseEvent {
  type: string
  [k: string]: unknown
}

export function useAgentChat(chatId: string | null) {
  const { data, mutate, isLoading, loadOlder, resetHistory, historyLoading, historyError } = useChatHistory(chatId)
  const mutateRef = useRef(mutate)
  mutateRef.current = mutate
  const [streamParts, setStreamPartsRaw] = useState<StreamPart[]>([])
  const setStreamParts = useCallback((action: React.SetStateAction<StreamPart[]>) => {
    setStreamPartsRaw((previous) => {
      const next = typeof action === "function" ? action(previous) : action
      let bytes = 0, begin = next.length
      while (begin > 0 && next.length - begin < 150) {
        const size = JSON.stringify(next[begin - 1]).length * 2
        if (bytes + size > 2 * 1024 ** 2) break
        bytes += size; begin--
      }
      return begin ? [{ kind: "note", text: "Ранние шаги скрыты из оперативного буфера; они сохранятся в истории хода." }, ...next.slice(begin)] : next
    })
  }, [])
  const [historyMutating, setHistoryMutating] = useState(false)
  const deleting = useRef(false)
  const [streaming, setStreaming] = useState(false)
  const [stopping, setStopping] = useState(false)
  const transportRef = useRef<AbortController | null>(null)
  const requestIdRef = useRef<string | null>(null)
  const stopPendingRef = useRef<string | null>(null)
  const [streamError, setStreamError] = useState<string | null>(null)
  const [endpoint, setEndpoint] = useState<{ providerId: string; model: string } | null>(null)
  /**
   * Дедлайн текущего LLM-запроса (epoch мс): момент, когда истечёт таймаут и
   * ход переключится на другой эндпоинт пула. null — запроса в полёте нет.
   * UI показывает по нему обратный отсчёт «сколько модели позволено думать».
   */
  const [llmDeadline, setLlmDeadline] = useState<number | null>(null)
  /** Кто ждёт ответа, когда это не рабочая модель хода (vision-делегация). */
  const [llmWaitModel, setLlmWaitModel] = useState<string | null>(null)
  /**
   * true — дедлайн относится к паузе пережидания квоты/кулдауна (llm-wait с
   * phase: "wait"), а не к LLM-запросу в полёте: статусная строка пишет
   * «пережидает лимиты», а не ложное «думает».
   */
  const [llmWaitPhase, setLlmWaitPhase] = useState(false)
  /**
   * true — дедлайн относится к фазе обработки результатов (llm-wait с
   * phase: "process"): ответ получен, идут парсинг/инструменты/сборка
   * следующего запроса. Статусная строка ведёт обратный отсчёт сторожевого
   * срока фазы, а не растущий секундомер (по требованию: «уже M:SS» не
   * говорит, сколько осталось ждать).
   */
  const [llmProcessPhase, setLlmProcessPhase] = useState(false)
  /**
   * Живой список задач текущего хода. null — стрим ещё ничего не прислал,
   * тогда панель берёт chat.tasks из истории (сервер сохраняет их в чате).
   */
  const [liveTasks, setLiveTasks] = useState<AgentTask[] | null>(null)
  const eventCursorRef = useRef<{ runId: string; eventId: number } | null>(null)
  const readerRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null)
  // Идентичность текущего чата в замыканиях стрима: смена чата не должна
  // позволить старому стриму писать в новый.
  const chatIdRef = useRef(chatId)
  chatIdRef.current = chatId
  /**
   * Защёлка «пользователь нажал Стоп» (id чата). Пока взведена, эффект
   * реконнекта не имеет права поднимать стрим заново: сервер мог ещё не
   * дописать runStatus=idle, и без защёлки реконнект замораживал интерфейс
   * обратно сразу после стопа. Сбрасывается новым ходом (send/rerun) и
   * сменой чата.
   */
  const stoppedByUserRef = useRef<string | null>(null)

  const applyEvent = useCallback<(ev: SseEvent, forChat: string) => void>(function applyEventToState(ev, forChat) {
    if (chatIdRef.current !== forChat) return
    switch (ev.type) {
      case "snapshot":
        setStreamParts([])
        setEndpoint(null); setLlmDeadline(null); setLiveTasks(null)
        setLlmWaitModel(null); setLlmWaitPhase(false); setLlmProcessPhase(false)
        if (Array.isArray(ev.events)) for (const event of ev.events) applyEventToState(event as SseEvent, forChat)
        break
      case "assistant-preview":
        setStreamParts((parts) => {
          const clean = parts.filter(part => part.kind !== "text" || !part.preview)
          return ev.text ? [...clean, { kind: "text", text: String(ev.text), preview: true }] : clean
        })
        break
      case "assistant-text":
        setStreamParts((p) => {
          const last = p[p.length - 1]
          if (last?.kind === "text") {
            return [...p.slice(0, -1), { kind: "text", text: last.text + String(ev.text ?? "") }]
          }
          return [...p, { kind: "text", text: String(ev.text ?? "") }]
        })
        break
      case "thinking":
        setStreamParts((p) => [...p, { kind: "thinking", text: String(ev.text ?? "") }])
        break
      case "tool-start":
        setStreamParts((p) => [
          ...p,
          {
            kind: "tool",
            callId: String(ev.callId),
            name: String(ev.name),
            args: String(ev.args ?? ""),
            status: "running",
          },
        ])
        break
      case "tool-end":
        setStreamParts((p) => {
          const source: StreamPart[] = p.some((part) => part.kind === "tool" && part.callId === ev.callId) ? p : [...p, {
            kind: "tool", callId: String(ev.callId), name: String(ev.name ?? "инструмент"), args: "{}", status: "running",
          }]
          return source.map((part) =>
            part.kind === "tool" && part.callId === ev.callId
              ? {
                  ...part,
                  status: ev.ok ? "ok" : "error",
                  result: String(ev.result ?? ""),
                  durationMs: Number(ev.durationMs ?? 0),
                  fileDiff: typeof ev.fileDiff === "string" ? ev.fileDiff : undefined,
                  images: Array.isArray(ev.images) ? (ev.images as Array<{ mimeType: string; data: string; url?: string }>) : undefined,
                  visionPath:
                    ev.visionPath === "self" || ev.visionPath === "delegated" || ev.visionPath === "dropped"
                      ? ev.visionPath
                      : undefined,
                  visionModel: typeof ev.visionModel === "string" ? ev.visionModel : undefined,
                }
              : part,
          )
        })
        break
      case "confirm-request":
        setStreamParts((p) => [
          ...p,
          {
            kind: "confirm",
            callId: String(ev.callId),
            toolName: String(ev.toolName),
            args: String(ev.args ?? ""),
            diffPreview: typeof ev.diffPreview === "string" ? ev.diffPreview : undefined,
          },
        ])
        break
      case "question-request":
        setStreamParts((p) => [
          ...p,
          {
            kind: "question",
            callId: String(ev.callId),
            question: String(ev.question ?? ""),
            options: Array.isArray(ev.options) ? (ev.options as string[]).map(String) : [],
          },
        ])
        break
      case "note":
        setStreamParts((p) => [...p, { kind: "note", text: String(ev.text ?? "") }])
        break
      case "endpoint":
        setEndpoint({ providerId: String(ev.providerId), model: String(ev.model) })
        break
      case "llm-wait":
        setLlmDeadline(typeof ev.deadlineAt === "number" ? ev.deadlineAt : null)
        // Подпись «кто ждёт»: задана только когда ответа ждёт НЕ рабочая
        // модель (vision-делегация). Сбрасывается вместе с дедлайном.
        setLlmWaitModel(typeof ev.deadlineAt === "number" && typeof ev.model === "string" ? ev.model : null)
        // Фаза «wait» — запроса в полёте нет, ход пережидает квоту/кулдаун:
        // статусная строка пишет «пережидает лимиты» вместо ложного «думает».
        setLlmWaitPhase(typeof ev.deadlineAt === "number" && ev.phase === "wait")
        // Фаза «process» — ответ получен, идёт обработка результатов: отсчёт
        // сторожевого срока фазы, подпись не должна врать «думает».
        setLlmProcessPhase(typeof ev.deadlineAt === "number" && ev.phase === "process")
        break
      case "tasks":
        setLiveTasks(Array.isArray(ev.tasks) ? (ev.tasks as AgentTask[]) : null)
        break
      case "error":
        setStreamError(String(ev.message ?? "ошибка"))
        break
      default:
        break
    }
  }, [setStreamParts])

  const consumeSse = useCallback(
    async (res: Response, forChat: string, signal: AbortSignal): Promise<boolean> => {
      if (!res.body || signal.aborted || chatIdRef.current !== forChat) return false
      const reader = res.body.getReader()
      readerRef.current = reader
      const decoder = new TextDecoder()
      let buf = ""
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (signal.aborted || chatIdRef.current !== forChat) return false
          if (done) break
          buf += decoder.decode(value, { stream: true })
          if (buf.length > 8 * 1024 ** 2) throw new Error("SSE frame exceeds the receive limit")
          // SSE-кадры разделяются пустой строкой.
          for (;;) {
            const idx = buf.indexOf("\n\n")
            if (idx < 0) break
            const frame = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const dataLine = frame.split("\n").find((l) => l.startsWith("data: "))
            if (!dataLine) continue
            try {
              const ev = JSON.parse(dataLine.slice(6)) as SseEvent
              const cursor = eventCursorRef.current
              if (ev.type !== "snapshot" && typeof ev.runId === "string" && typeof ev.eventId === "number" &&
                  cursor?.runId === ev.runId && ev.eventId <= cursor.eventId) continue
              applyEvent(ev, forChat)
              if (typeof ev.runId === "string" && typeof ev.eventId === "number") eventCursorRef.current = { runId: ev.runId, eventId: ev.eventId }
              if (ev.type === "done") {
                // Refresh first: persist mode may already have started the next
                // turn. Keep Stop visible until that status has been received.
                await mutateRef.current()
                if (!signal.aborted && chatIdRef.current === forChat) {
                  setStreaming(false)
                  setStreamParts([])
                  setLlmDeadline(null)
                  setLlmWaitModel(null)
                  setLiveTasks(null)
                  setLlmWaitPhase(false)
                  setLlmProcessPhase(false)
                }
                return true
              }
            } catch {
              // Битый кадр не роняет стрим.
            }
          }
        }
      } finally {
        if (readerRef.current === reader) readerRef.current = null
        void reader.cancel().catch(() => {})
      }
      return false
    },
    [applyEvent, setStreamParts],
  )

  const reconnect = useCallback(async (forChat: string, existingSignal?: AbortSignal) => {
    if (document.hidden || chatIdRef.current !== forChat || stoppedByUserRef.current === forChat) return
    let signal = existingSignal
    if (!signal) {
      transportRef.current?.abort()
      const controller = new AbortController()
      transportRef.current = controller
      signal = controller.signal
    }
    const current = () => !signal.aborted && chatIdRef.current === forChat && stoppedByUserRef.current !== forChat
    if (!current()) return
    setStreaming(true)
    for (let attempt = 0; current(); attempt++) {
      try {
        const cursor = eventCursorRef.current
        const query = cursor ? `?runId=${encodeURIComponent(cursor.runId)}&after=${cursor.eventId}` : ""
        const res = await fetch(`/api/agent/chats/${forChat}/message${query}`, { signal })
        if (!current()) return
        if (res.ok) {
          if (!cursor) setStreamParts([])
          if (await consumeSse(res, forChat, signal)) return
        }
      } catch {
        // A broken SSE connection does not mean the server-side turn ended.
      }
      if (!current()) return
      try {
        const chatRes = await fetch(`/api/agent/chats/${forChat}?limit=50`, { signal })
        if (!current()) return
        if (chatRes.ok) {
          const body = (await chatRes.json()) as ChatPage
          if (!current()) return
          if (body.chat?.runStatus === "idle") {
            await mutateRef.current({ chat: body.chat, page: body.page }, { revalidate: false })
            break
          }
        }
      } catch {
        // Keep Stop visible while the server is unavailable.
      }
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve() }
        const timer = setTimeout(done, Math.min(1000 * 2 ** Math.min(attempt, 3), 5000))
        signal.addEventListener("abort", done, { once: true })
        if (signal.aborted) done()
      })
    }
    if (current()) {
      setStreaming(false)
      setStreamParts([])
      setLlmDeadline(null)
      setLlmWaitModel(null)
      setLlmWaitPhase(false)
      setLlmProcessPhase(false)
      setLiveTasks(null)
    }
  }, [consumeSse, setStreamParts])

  const beginRequest = useCallback(() => {
    resetHistory()
    transportRef.current?.abort()
    const controller = new AbortController()
    transportRef.current = controller
    requestIdRef.current = crypto.randomUUID()
    stoppedByUserRef.current = null
    eventCursorRef.current = null
    return controller.signal
  }, [resetHistory])

  /** Отправка сообщения; поднимает SSE и ведёт его до done. */
  const send = useCallback(
    async (text: string, opts?: { onAccepted?: () => void; selection?: RequestSelection; attachments?: AgentAttachment[]; planMode?: boolean; persistMode?: boolean }) => {
      if (!chatId || stopPendingRef.current === chatId) return
      const signal = beginRequest()
      setStreamError(null)
      setStreamParts([])
      setStreaming(true)
      // Оптимистичное сообщение пользователя, чтобы оно появилось сразу.
      void mutate(
        (cur) =>
          cur
            ? {
                ...cur,
                chat: {
                  ...cur.chat,
                  messages: [
                    ...cur.chat.messages,
                    { role: "user" as const, text, attachments: opts?.attachments, at: Date.now() },
                  ],
                },
              }
            : cur,
        { revalidate: false },
      )
      try {
        const res = await fetch(`/api/agent/chats/${chatId}/message`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal,
          body: JSON.stringify({
            requestId: requestIdRef.current,
            selection: opts?.selection,
            text,
            attachments: opts?.attachments,
            planMode: opts?.planMode,
            persistMode: opts?.persistMode,
          }),
        })
        if (signal.aborted || chatIdRef.current !== chatId) return
        if (!res.ok) {
          const err = await res.json().catch(() => ({}))
          setStreamError(typeof err.error === "string" ? err.error : `ошибка ${res.status}`)
          if (res.status === 409 && opts?.selection) window.dispatchEvent(new CustomEvent("agent-request-stale", {detail: chatId}))
          setStreaming(false)
          void mutate()
          return
        }
        opts?.onAccepted?.()
        if (!await consumeSse(res, chatId, signal)) await reconnect(chatId, signal)
      } catch (e) {
        if (signal.aborted || chatIdRef.current !== chatId) return
        setStreamError(e instanceof Error ? e.message : String(e))
        await reconnect(chatId, signal)
      }
    },
    [chatId, consumeSse, mutate, beginRequest, reconnect, setStreamParts],
  )

  /**
   * Запуск хода по имеющейся истории без нового сообщения. Используется для
   * «перегенерировать ответ» и после правки сообщения: сервер требует, чтобы
   * история заканчивалась сообщением пользователя.
   */
  const rerun = useCallback(async () => {
    if (!chatId || stopPendingRef.current === chatId) return
    const signal = beginRequest()
    setStreamError(null)
    setStreamParts([])
    setStreaming(true)
    try {
      const res = await fetch(`/api/agent/chats/${chatId}/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({ rerun: true, requestId: requestIdRef.current }),
      })
      if (signal.aborted || chatIdRef.current !== chatId) return
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        setStreamError(typeof err.error === "string" ? err.error : `ошибка ${res.status}`)
        setStreaming(false)
        void mutate()
        return
      }
      if (!await consumeSse(res, chatId, signal)) await reconnect(chatId, signal)
    } catch (e) {
      if (signal.aborted || chatIdRef.current !== chatId) return
      setStreamError(e instanceof Error ? e.message : String(e))
      await reconnect(chatId, signal)
    }
  }, [chatId, consumeSse, mutate, beginRequest, reconnect, setStreamParts])

  const deleteMessage = useCallback(async (index: number, mode: MessageDeleteMode) => {
    if (!chatId || deleting.current) return
    const target = chatId
    deleting.current = true; setHistoryMutating(true)
    try {
      const query = new URLSearchParams({ index: String(index), mode, compact: "1" })
      if (data?.chat.updatedAt !== undefined) query.set("expectedUpdatedAt", String(data.chat.updatedAt))
      const res = await fetch(`/api/agent/chats/${target}/messages?${query}`, { method: "DELETE" })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        if (chatIdRef.current === target) setStreamError(typeof err.error === "string" ? err.error : `ошибка ${res.status}`)
      }
      await mutate()
      if (res.ok && chatIdRef.current === target) {
        resetHistory()
        window.dispatchEvent(new CustomEvent("agent-request-stale", { detail: target }))
      }
    } catch (error) {
      if (chatIdRef.current === target) setStreamError(error instanceof Error ? error.message : "Не удалось удалить сообщения")
    } finally { deleting.current = false; setHistoryMutating(false) }
  }, [chatId, data?.chat.updatedAt, mutate, resetHistory])

  /**
   * Правка сообщения пользователя: сервер переписывает текст, оставляет
   * только keepAttachments, добавляет addAttachments (новые загрузки) и
   * обрезает всё после — затем ход перезапускается, чтобы на новую
   * формулировку появился новый ответ.
   */
  const editMessage = useCallback(
    async (index: number, text: string, keepAttachments: string[], addAttachments: AgentAttachment[] = []) => {
      if (!chatId) return
      const res = await fetch(`/api/agent/chats/${chatId}/messages?compact=1`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ index, text, keepAttachments, addAttachments }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        setStreamError(typeof err.error === "string" ? err.error : `ошибка ${res.status}`)
        void mutate()
        return
      }
      await mutate()
      await rerun()
    },
    [chatId, mutate, rerun],
  )

  /**
   * Перегенерация ответа: обрезает историю до ближайшего сообщения
   * пользователя ПЕРЕД указанным индексом (вместе с ответом уходят и
   * сопутствующие confirm/план-сообщения того же хода) и перезапускает ход.
   */
  const regenerate = useCallback(
    async (index: number) => {
      if (!chatId) return
      const res = await fetch(`/api/agent/chats/${chatId}/messages?index=${index}&regenerate=1`, { method: "DELETE" })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        setStreamError(typeof err.error === "string" ? err.error : `ошибка ${res.status}`)
        return
      }
      await mutate()
      await rerun()
    },
    [chatId, mutate, rerun],
  )

  /** Ответ на confirm-запрос (кнопки в карточке). */
  const confirm = useCallback(
    async (callId: string, approved: boolean, alwaysAllow?: boolean) => {
      if (!chatId) return
      await fetch(`/api/agent/chats/${chatId}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callId, approved, alwaysAllow }),
      })
      // Карточка confirm в стриме уже сыграла роль — убираем, ход продолжится.
      setStreamParts((p) => p.filter((part) => !(part.kind === "confirm" && part.callId === callId)))
    },
    [chatId, setStreamParts],
  )

  /** Ответ на вопрос ask_user (кнопки-варианты или свой текст в карточке). */
  const answerQuestion = useCallback(
    async (callId: string, answer: string) => {
      if (!chatId) return
      await fetch(`/api/agent/chats/${chatId}/answer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callId, answer }),
      })
      // Карточка вопроса в стриме сыграла роль — убираем, ход продолжится.
      setStreamParts((p) => p.filter((part) => !(part.kind === "question" && part.callId === callId)))
    },
    [chatId, setStreamParts],
  )

  const stop = useCallback(async () => {
    if (!chatId || stopPendingRef.current === chatId) return
    const forChat = chatId
    const requestId = requestIdRef.current
    stopPendingRef.current = forChat
    stoppedByUserRef.current = forChat
    setStopping(true)
    setStreamError(null)
    transportRef.current?.abort()
    void readerRef.current?.cancel().catch(() => {})
    readerRef.current = null
    try {
      await requestChatStop(forChat, requestId)
      if (chatIdRef.current !== forChat) return
      setStreaming(false)
      setStreamParts([])
      setLlmDeadline(null)
      setLlmWaitModel(null)
      setLlmWaitPhase(false)
      setLlmProcessPhase(false)
      setLiveTasks(null)
      await mutate((cur) => cur ? { ...cur, chat: { ...cur.chat, runStatus: "idle" as const } } : cur, { revalidate: false })
      void mutate()
    } catch (error) {
      if (chatIdRef.current !== forChat) return
      // Keep the operation visible and allow another Stop attempt. Never report
      // a successful stop based solely on closing the local SSE reader.
      stoppedByUserRef.current = null
    eventCursorRef.current = null
      setStreamError(`Не удалось остановить ход: ${error instanceof Error ? error.message : String(error)}. Нажмите «Стоп» ещё раз.`)
      setStreaming(true)
      void reconnect(forChat)
    } finally {
      if (stopPendingRef.current === forChat) stopPendingRef.current = null
      if (chatIdRef.current === forChat) setStopping(false)
    }
  }, [chatId, mutate, reconnect, setStreamParts])

  // Each chat owns its transport; late responses from the previous chat are ignored.
  useEffect(() => {
    stoppedByUserRef.current = null
    eventCursorRef.current = null
    requestIdRef.current = null
    stopPendingRef.current = null
    setStopping(false)
    setStreamParts([])
    setStreaming(false)
    setStreamError(null)
    setEndpoint(null)
    setLiveTasks(null)
    setLlmDeadline(null)
    setLlmWaitModel(null)
    setLlmWaitPhase(false)
    setLlmProcessPhase(false)
    return () => {
      transportRef.current?.abort()
      void readerRef.current?.cancel().catch(() => {})
      readerRef.current = null
    }
  }, [chatId, setStreamParts])

  // Реконнект к стриму всякий раз, когда ход на сервере жив (runStatus
  // running/awaiting-confirm), а стрима нет. streaming ОБЯЗАН быть в
  // зависимостях: раньше его тут намеренно не было («один раз на смену
  // чата/статуса»), и падение стрима ПОСЕРЕДИНЕ хода эффект не перезапускало —
  // строка статуса с моделью и таймером пропадала навсегда при живом ходе,
  // а события копились и вываливались пачкой после стопа (живой случай).
  // Петля не возникает: реконнект поднимает streaming в true, эффект
  // перезапускается и сразу выходит по условию.
  const needsResume = useRef(false)
  const liveRef = useRef(false)
  liveRef.current = streaming || stopping || data?.chat.runStatus === "running" || data?.chat.runStatus === "awaiting-confirm"
  useEffect(() => {
    const visibility = () => {
      if (document.hidden) {
        if (liveRef.current && transportRef.current) { needsResume.current = true; transportRef.current.abort() }
      } else if (needsResume.current) {
        needsResume.current = false
        if (chatId) void reconnect(chatId)
      } else { void mutateRef.current() }
    }
    document.addEventListener("visibilitychange", visibility)
    return () => document.removeEventListener("visibilitychange", visibility)
  }, [chatId, reconnect])
  const runStatus = data?.chat.runStatus
  useEffect(() => {
    if (!chatId || document.hidden) return
    // Пользователь только что нажал Стоп по этому чату — не воскрешаем стрим,
    // даже если сервер ещё отдаёт runStatus=running. Защёлку снимет новый ход.
    if (stoppedByUserRef.current === chatId) return
    if ((runStatus === "running" || runStatus === "awaiting-confirm") && !streaming) {
      void reconnect(chatId)
    }
  }, [chatId, runStatus, streaming, reconnect])


  return {
    chat: data?.chat ?? null,
    page: data?.page,
    loadOlder,
    historyLoading,
    historyError,
    isLoading,
    streamParts,
    streaming,
    stopping,
    active: stopping || streaming || data?.chat.runStatus === "running" || data?.chat.runStatus === "awaiting-confirm",
    streamError,
    endpoint,
    /** Дедлайн текущего LLM-запроса для обратного отсчёта до смены эндпоинта. */
    llmDeadline,
    llmWaitModel,
    llmWaitPhase,
    llmProcessPhase,
    /** Живой список из стрима или сохранённый в чате — в этом порядке. */
    tasks: liveTasks ?? data?.chat.tasks ?? null,
    send,
    confirm,
    answerQuestion,
    stop,
    deleteMessage,
    historyMutating,
    editMessage,
    regenerate,
    refresh: () => void mutate(),
  }
}
