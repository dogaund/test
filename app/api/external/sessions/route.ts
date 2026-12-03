import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { externalSessions } from "@/lib/mcp-hub/external/sessions"
import { externalApprovals } from "@/lib/mcp-hub/external/approvals"

export const dynamic = "force-dynamic"

/**
 * ARCH7 §2.3 (этап 7.4): «Внешние сессии» — журнал вызовов внешних клиентов
 * (не чат: без машины цели и <state>) и очередь одобрения guarded.
 * GET — сессии и ожидающие одобрения; POST {action: "stop" | "forget", key} —
 * остановить сессию (отзыв ключа, отмена незавершённых вызовов) или убрать её
 * из списка со снятием отзыва.
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  return NextResponse.json({ sessions: externalSessions().list(), approvals: externalApprovals().list() })
}

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  let input: { action?: unknown; key?: unknown }
  try { input = (await request.json()) as { action?: unknown; key?: unknown } } catch { input = {} }
  if (typeof input.key !== "string" || !input.key) return NextResponse.json({ error: "key должен быть строкой" }, { status: 400 })
  if (input.action === "stop") return NextResponse.json({ ok: true, known: externalSessions().stop(input.key) })
  if (input.action === "forget") return NextResponse.json({ ok: externalSessions().forget(input.key) })
  return NextResponse.json({ error: "action — stop или forget" }, { status: 400 })
}
