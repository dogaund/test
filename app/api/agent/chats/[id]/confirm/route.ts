/** Ответ пользователя на confirm-request идущего хода. */

import type { NextRequest } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { agentSession } from "@/lib/mcp-hub/agent/wiring"

export const runtime = "nodejs"

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  // Guard обязателен: подтверждение разрешает выполнение опасного инструмента.
  const denied = await guardDashboardRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  let body: { callId?: string; approved?: boolean; alwaysAllow?: boolean }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: "ожидается JSON" }, { status: 400 })
  }
  if (!body.callId || typeof body.approved !== "boolean") {
    return Response.json({ error: "нужны callId и approved" }, { status: 400 })
  }
  const ok = agentSession().resolveConfirm(id, body.callId, body.approved, body.alwaysAllow)
  if (!ok) return Response.json({ error: "нет ожидающего подтверждения с таким callId" }, { status: 409 })
  return Response.json({ ok: true })
}
