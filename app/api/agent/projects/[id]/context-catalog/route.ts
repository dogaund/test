import { NextResponse } from "next/server"
import fs from "node:fs"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { getProject } from "@/lib/mcp-hub/agent/store"
import { codeIndexFor } from "@/lib/mcp-hub/code-index/service"
import { contextCatalogOp, type ContextCatalogRequest } from "@/lib/mcp-hub/code-index/context-catalog-op"
import { estimateTextTokens } from "@/lib/mcp-hub/agent/token-estimate"

export const dynamic = "force-dynamic"
export const maxDuration = 120

/** X17 (живой A/B drex-context-controller): read-only каталог кодового индекса
 *  проекта для внешнего контроллера контекста бенча (bench/drex-context.mjs).
 *  Тот же сервис индекса (codeIndexFor по каталогу проекта), что у инструментов
 *  code_outline/repo_map агента; ход, промпт и история чата не меняются. */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const { id } = await ctx.params
  const project = getProject(id)
  if (!project) return NextResponse.json({ error: `проект не найден: ${id}` }, { status: 404 })
  let body: ContextCatalogRequest
  try {
    body = (await request.json()) as ContextCatalogRequest
  } catch {
    return NextResponse.json({ error: "тело запроса не JSON" }, { status: 400 })
  }
  if (!["warm", "candidates", "neighbors", "excerpt"].includes(body?.op)) return NextResponse.json({ error: "op: warm | candidates | neighbors | excerpt" }, { status: 400 })
  const settings = getHubManager().settings().codeIndex
  if (!settings.enabled) return NextResponse.json({ error: "кодовый индекс выключен в настройках хаба" }, { status: 409 })
  let root = project.dir
  try { root = fs.realpathSync(project.dir) } catch { /* каталог как есть */ }
  try {
    const result = await contextCatalogOp(codeIndexFor(root, () => settings), body, estimateTextTokens)
    return NextResponse.json(result)
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
