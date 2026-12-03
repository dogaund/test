/**
 * Управление историей чата: обрезка хвоста и правка сообщений пользователя.
 *
 * DELETE ?index=N — удалить сообщение N и всё после него («чистка контекста»).
 * PATCH { index, text, keepAttachments } — переписать сообщение пользователя
 * и обрезать всё после; перезапуск хода делает клиент отдельным запросом
 * (POST message { rerun: true }), чтобы правка без перегенерации тоже была
 * возможна программно.
 *
 * Обе операции запрещены во время идущего хода: движок держит историю в
 * памяти цикла, и правка «из-под него» дала бы расхождение с диском.
 */

import type { NextRequest } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { agentSession } from "@/lib/mcp-hub/agent/wiring"
import { deleteMessages, editUserMessage, getChat, truncateMessages } from "@/lib/mcp-hub/agent/store"
import type { MessageDeleteMode } from "@/lib/mcp-hub/agent/types"
import { sanitizeAttachments } from "@/lib/mcp-hub/agent/attachments"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** Общие проверки обеих операций; null — можно работать. */
function precheck(id: string): Response | null {
  if (!getChat(id)) return Response.json({ error: "чат не найден" }, { status: 404 })
  if (agentSession().isRunning(id)) {
    return Response.json({ error: "ход идёт — остановите его перед правкой истории" }, { status: 409 })
  }
  return null
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  const bad = precheck(id)
  if (bad) return bad

  const rawIndex = req.nextUrl.searchParams.get("index")
  if (rawIndex === null || !/^\d+$/.test(rawIndex)) return Response.json({ error: "Некорректный индекс сообщения" }, { status: 400 })
  let index = Number(rawIndex)
  const expected = req.nextUrl.searchParams.get("expectedUpdatedAt")
  if (expected !== null && Number(expected) !== getChat(id)!.updatedAt) return Response.json({ error: "История изменилась. Повторите удаление после обновления." }, { status: 409 })
  try {
    if (req.nextUrl.searchParams.get("regenerate") === "1") {
      const source = getChat(id)!
      if (!Number.isSafeInteger(index) || index < 0 || index >= source.messages.length) return Response.json({ error: "Некорректный индекс сообщения" }, { status: 400 })
      let user = Math.min(index, source.messages.length - 1)
      while (user >= 0 && source.messages[user].role !== "user") user--
      if (user < 0) return Response.json({ error: "Нет сообщения пользователя для перегенерации" }, { status: 400 })
      index = user + 1
      if (index >= source.messages.length) return Response.json({ ok: true })
    }
    const mode = req.nextUrl.searchParams.get("mode") ?? "following"
    if (!["current", "following", "previous"].includes(mode)) return Response.json({ error: "Некорректный режим удаления" }, { status: 400 })
    const chat = req.nextUrl.searchParams.get("regenerate") === "1" ? truncateMessages(id, index) : deleteMessages(id, index, mode as MessageDeleteMode)
    return (req.nextUrl.searchParams.get("regenerate") === "1" || req.nextUrl.searchParams.get("compact") === "1") ? Response.json({ ok: true }) : Response.json({ chat })
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  const bad = precheck(id)
  if (bad) return bad

  let body: { index?: unknown; text?: unknown; keepAttachments?: unknown; addAttachments?: unknown }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: "ожидается JSON" }, { status: 400 })
  }
  const index = Number(body.index)
  const text = typeof body.text === "string" ? body.text : ""
  const keep = Array.isArray(body.keepAttachments)
    ? body.keepAttachments.filter((n): n is string => typeof n === "string")
    : []
  // Новые вложения в правку идут тем же путём недоверия, что и в message-роуте:
  // клиент присылает лишь имена уже загруженных файлов, метаданные
  // восстанавливаются по содержимому uploads/<chatId>/.
  const add = sanitizeAttachments(id, body.addAttachments)
  try {
    const chat = editUserMessage(id, index, text, keep, add)
    return req.nextUrl.searchParams.get("compact") === "1" ? Response.json({ ok: true }) : Response.json({ chat })
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
}
