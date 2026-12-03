import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getProject } from "@/lib/mcp-hub/agent/store"
import { recentHookFailures } from "@/lib/mcp-hub/pipeline/hooks"

export const dynamic = "force-dynamic"

/**
 * ARCH7 §2.6 (этап 7.6b): хуки проекта и последние сбои их команд (код выхода ≠ 0,
 * таймаут, ошибка запуска) — для редактора «Хуки проекта». Сохранение — PATCH
 * /api/agent/projects/[id] с settings.hooks (проверка validateProjectHooks).
 */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const { id } = await ctx.params
  const project = getProject(id)
  if (!project) return NextResponse.json({ error: `проект не найден: ${id}` }, { status: 404 })
  return NextResponse.json({ hooks: project.settings.hooks ?? {}, failures: recentHookFailures(project.dir) }, { headers: { "Cache-Control": "no-store" } })
}
