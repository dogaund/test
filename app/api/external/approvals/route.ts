import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { externalApprovals } from "@/lib/mcp-hub/external/approvals"

export const dynamic = "force-dynamic"

/** ARCH7 §2.3, §7.1 (этап 7.4): решение человека по ожидающему вызову guarded — POST {id, decision: "approve" | "deny"}. */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  let input: { id?: unknown; decision?: unknown }
  try { input = (await request.json()) as { id?: unknown; decision?: unknown } } catch { input = {} }
  if (typeof input.id !== "string" || (input.decision !== "approve" && input.decision !== "deny")) {
    return NextResponse.json({ error: "нужны id и decision: approve | deny" }, { status: 400 })
  }
  const ok = externalApprovals().resolve(input.id, input.decision)
  return NextResponse.json({ ok }, { status: ok ? 200 : 404 })
}
