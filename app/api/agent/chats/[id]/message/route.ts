import { accessOverride } from "@/lib/mcp-hub/agent/core/policy/mode"
import { validateRequestImages } from "@/lib/mcp-hub/agent/request-image-server"
import type { RequestSelection } from "@/lib/mcp-hub/agent/request-preview"
/**
 * Отправка сообщения в чат агента → SSE-стрим хода.
 *
 * Контракт с движком: сообщение пользователя записывает ЭТОТ маршрут (движок
 * не знает про multipart и загрузки), затем стартует ход и транслирует его
 * события как SSE. Обрыв соединения НЕ прерывает ход — цикл живёт в
 * AgentSessionService; переоткрытый GET того же маршрута получает реплей
 * буфера событий с начала хода.
 */

import type { NextRequest } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { agentSession } from "@/lib/mcp-hub/agent/wiring"
import { getChat } from "@/lib/mcp-hub/agent/store"
import type { AgentEvent } from "@/lib/mcp-hub/agent/session"
import type { AgentAttachment } from "@/lib/mcp-hub/agent/types"
import { sanitizeAttachments } from "@/lib/mcp-hub/agent/attachments"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function sseStream(chatId: string, cursor?: { runId: string; eventId: number }): Response {
  const svc = agentSession()
  const encoder = new TextEncoder()
  let unsub: (() => void) | null = null
  let closed = false
  let heartbeat: ReturnType<typeof setInterval> | null = null
  const stream = new ReadableStream({
    start(controller) {
      const stop = () => {
        unsub?.()
        if (heartbeat !== null) {
          clearInterval(heartbeat)
          heartbeat = null
        }
      }
      const send = (ev: AgentEvent) => {
        if (closed) return
        try {
          if ((controller.desiredSize ?? 0) <= 0) { closed = true; stop(); controller.close(); return }
          controller.enqueue(encoder.encode(`${ev.runId ? `id: ${ev.runId}:${ev.eventId}\n` : ""}data: ${JSON.stringify(ev)}\n\n`))
          if (ev.type === "done") {
            closed = true
            stop()
            controller.close()
          }
        } catch {
          closed = true
          // Клиент ушёл: отписываемся, ход продолжается на сервере.
          stop()
        }
      }
      // Heartbeat обязателен: во время длинных пауз хода (ожидание квоты 429
      // доходит до 120с) событий нет вовсе, и молчащее SSE-соединение убивают
      // по idle прокси/dev-сервер — клиент терял стрим, статусная строка
      // пропадала, а сообщения «вываливались» пачкой только после стопа.
      // Комментарий-кадр `: ping` — часть протокола SSE, клиентский парсер
      // кадров без `data: ` его игнорирует.
      heartbeat = setInterval(() => {
        try {
          if (!closed && (controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(`: ping\n\n`))
        } catch {
          stop()
        }
      }, 15_000)
      unsub = svc.subscribe(chatId, send, cursor)
      if (closed) stop()
      if (!unsub) {
        // Хода нет (уже завершился до подписки): отдаём done, клиент перечитает историю.
        send({ type: "done", status: "idle" })
      }
    },
    cancel() {
      closed = true
      unsub?.()
      if (heartbeat !== null) {
        clearInterval(heartbeat)
        heartbeat = null
      }
    },
  }, { highWaterMark: 4 * 1024 * 1024, size: (chunk) => chunk.byteLength })
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  })
}

/** POST: записать сообщение пользователя, запустить ход, стримить события. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  // Guard обязателен: маршрут запускает инструменты с правами хаба.
  const denied = await guardDashboardRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  const chat = getChat(id)
  if (!chat) return Response.json({ error: "чат не найден" }, { status: 404 })

  let body: { text?: string; attachments?: unknown; planMode?: boolean; persistMode?: boolean; rerun?: boolean; requestId?: string; selection?: RequestSelection; goalKind?: unknown }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: "ожидается JSON" }, { status: 400 })
  }
  const requestId = typeof body.requestId === "string" && body.requestId.length > 0 && body.requestId.length <= 128 ? body.requestId : undefined
  if (requestId && chat.requestIds?.includes(requestId)) return sseStream(id)
  // rerun: запустить ход по имеющейся истории БЕЗ нового сообщения — это
  // «перегенерировать ответ» и продолжение после правки сообщения (клиент
  // сначала обрезает историю через /messages, затем зовёт rerun).
  const rerun = body.rerun === true
  if (body.text !== undefined && typeof body.text !== "string") return Response.json({ error: "text должен быть строкой" }, { status: 400 })
  const text = (body.text ?? "").trim()
  // Метаданные вложений пришли от клиента — доверять им нельзя (см. sanitizeAttachments).
  const clean = rerun ? [] : sanitizeAttachments(id, body.attachments)
  const attachments: AgentAttachment[] | undefined = clean.length ? clean : undefined
  if (!rerun && !text && !attachments) {
    return Response.json({ error: "пустое сообщение" }, { status: 400 })
  }
  if (rerun) {
    const last = chat.messages[chat.messages.length - 1]
    if (!last || last.role !== "user") {
      return Response.json(
        { error: "перезапуск возможен, только когда история заканчивается сообщением пользователя" },
        { status: 400 },
      )
    }
  }

  const svc = agentSession()
  if (svc.isStartCancelled(id, requestId)) {
    return Response.json({ error: "ход отменён до запуска" }, { status: 409 })
  }
  if (svc.isRunning(id)) {
    return Response.json({ error: "ход уже идёт — дождитесь завершения или остановите" }, { status: 409 })
  }

  let prepared
  if (body.selection && !rerun) {
    try { prepared = svc.validateRequest(id, text, attachments ?? [], body.planMode, body.selection); if (prepared.messages.some(m => m.images?.length)) await validateRequestImages(prepared.messages) }
    catch (err) { return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 409 }) }
  }
  if (svc.isRunning(id) || svc.isStartCancelled(id, requestId)) return Response.json({error: "Ход уже запущен или отменён"},{status: 409})
  // ТЗ-АРХ-2 (§3.3.4, фикс B-06): АТОМАРНАЯ отправка — проверка запуска,
  // user-патч (planMode/persistMode/сброс continuation), запись сообщения и
  // startTurn выполняются в ОДНОЙ секции chatRepository() внутри
  // AgentSessionService.submitUserMessage. Если startTurn вернул false или
  // бросил — сообщение ПОЛНОСТЬЮ откатывается: сиротских записей на диске
  // не остаётся (прежний код писал appendMessage ДО startTurn вне лока).
  const submitted = await svc.submitUserMessage(id, {
    text,
    attachments,
    // ARCH6 §4.1: переключатели UI → оси режима (граница API; ядро флаги не читает).
    mode: {
      ...accessOverride(typeof body.planMode === "boolean" ? body.planMode : undefined),
      ...(typeof body.persistMode === "boolean" ? { completion: body.persistMode ? "persist" as const : "single" as const } : {}),
    },
    rerun,
    requestId,
    prepared,
    // ТЗ V39-01: явное намерение пользователя (режим задачи) — только из белого списка.
    goalKind: body.goalKind === "answer" || body.goalKind === "read-only" || body.goalKind === "code-change" || body.goalKind === "web-change" ? body.goalKind : undefined,
  })
  if (!("started" in submitted)) {
    return Response.json({ error: submitted.error }, { status: submitted.status })
  }
  return sseStream(id)
}

/** GET: переподключение к идущему ходу (реплей буфера) без нового сообщения. */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const chat = getChat(id)
  if (!chat) return Response.json({ error: "чат не найден" }, { status: 404 })
  const url = new URL(req.url)
  const runId = url.searchParams.get("runId"), after = Number(url.searchParams.get("after"))
  const cursor = runId && Number.isSafeInteger(after) && after >= 0 ? { runId, eventId: after } : undefined
  return sseStream(id, cursor)
}
