import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { searchChats } from "@/lib/mcp-hub/agent/store"

export const dynamic = "force-dynamic"

/** Поиск по содержимому чатов всех проектов: ?q=<запрос>. */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const q = new URL(request.url).searchParams.get("q") ?? ""
  if (!q.trim()) return NextResponse.json({ hits: [] })
  return NextResponse.json({ hits: searchChats(q) })
}
