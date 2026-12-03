import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { deleteProject, getProject, listChatSummaries, updateProject } from "@/lib/mcp-hub/agent/store"
import { unresolvedToolActions } from "@/lib/mcp-hub/agent/tool-action-journal"
import { removeDirAllowed } from "@/lib/mcp-hub/agent/dir-sync"
import type { AgentProjectSettings } from "@/lib/mcp-hub/agent/types"

export const dynamic = "force-dynamic"

/** ТЗ-3 (C1): состояние проекта для предполётной проверки бенча — в том числе
 *  числовой unresolvedActionsCount (раньше факты preflight всегда держали null). */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const { id } = await ctx.params
  const project = getProject(id)
  if (!project) return NextResponse.json({ error: `проект не найден: ${id}` }, { status: 404 })
  let unresolvedActionsCount = 0
  try {
    unresolvedActionsCount = listChatSummaries(id).reduce((sum, chat) => sum + unresolvedToolActions(chat.id).length, 0)
  } catch {
    unresolvedActionsCount = 0
  }
  return NextResponse.json({ project, unresolvedActionsCount })
}

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const { id } = await ctx.params

  let body: { name?: string; settings?: Partial<AgentProjectSettings> }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "тело запроса не JSON" }, { status: 400 })
  }
  try {
    const project = updateProject(id, { name: body.name, settings: body.settings })
    return NextResponse.json({ project })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const { id } = await ctx.params

  if (!getProject(id)) {
    return NextResponse.json({ error: `проект не найден: ${id}` }, { status: 404 })
  }
  try {
    // store решает, надо ли убирать директорию (второй проект на ту же папку,
    // dirWasPreexisting), а конфиг с перезапуском серверов трогаем здесь.
    const { shouldRemoveDir, dir } = deleteProject(id)
    if (shouldRemoveDir) {
      await removeDirAllowed(dir, getHubManager())
    }
    return NextResponse.json({ ok: true, dirRemoved: shouldRemoveDir })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
}
