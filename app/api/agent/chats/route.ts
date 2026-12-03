import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { createChat, listChatSummaries } from "@/lib/mcp-hub/agent/store"

export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const projectId = new URL(request.url).searchParams.get("projectId")
  if (!projectId) return NextResponse.json({ error: "нужен параметр projectId" }, { status: 400 })
  const chats = listChatSummaries(projectId)
  const params = new URL(request.url).searchParams
  if (params.has("limit")) {
    const limit = Math.min(100, Math.max(1, Math.floor(Number(params.get("limit"))) || 50))
    const start = Math.max(0, Math.min(Math.floor(Number(params.get("offset"))) || 0, Math.max(0, Math.ceil(chats.length / limit) - 1) * limit))
    return conditionalJson(request, { chats: chats.slice(start, start + limit), page: { start, end: Math.min(chats.length, start + limit), total: chats.length } })
  }
  return conditionalJson(request, { chats })
}

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  let body: { projectId?: string }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "тело запроса не JSON" }, { status: 400 })
  }
  if (typeof body.projectId !== "string") {
    return NextResponse.json({ error: "нужно поле projectId" }, { status: 400 })
  }
  try {
    return NextResponse.json({ chat: createChat(body.projectId) })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
}
