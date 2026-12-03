/** Ответ пользователя на вопрос ask_user идущего хода. */

import type { NextRequest } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { agentSession } from "@/lib/mcp-hub/agent/wiring"

export const runtime = "nodejs"

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  // Guard обязателен: ответ продолжает выполнение хода с правами хаба.
  const denied = await guardDashboardRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  let body: { callId?: string; answer?: string }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: "ожидается JSON" }, { status: 400 })
  }
  const answer = (body.answer ?? "").trim()
  if (!body.callId || !answer) {
    return Response.json({ error: "нужны callId и непустой answer" }, { status: 400 })
  }
  const ok = agentSession().resolveQuestion(id, body.callId, answer)
  if (!ok) return Response.json({ error: "нет ожидающего вопроса с таким callId" }, { status: 409 })
  return Response.json({ ok: true })
}
