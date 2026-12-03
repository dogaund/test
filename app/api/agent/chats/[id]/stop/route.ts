/** Остановка идущего хода кнопкой. Частичный текст сохраняется движком. */

import type { NextRequest } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { agentSession } from "@/lib/mcp-hub/agent/wiring"
import { getChat } from "@/lib/mcp-hub/agent/store"

export const runtime = "nodejs"

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  if (!getChat(id)) return Response.json({ error: "чат не найден" }, { status: 404 })
  const body = await req.json().catch(() => ({}))
  const requestId = typeof body?.requestId === "string" && body.requestId.length <= 128 ? body.requestId : undefined
  agentSession().stopTurn(id, requestId)
  // Idempotent: the turn may have completed while the stop request was in flight.
  return Response.json({ ok: true })
}
