import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { createProject, listProjects, validateProjectDir } from "@/lib/mcp-hub/agent/store"
import { ensureDirAllowed } from "@/lib/mcp-hub/agent/dir-sync"

export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  return conditionalJson(request, { projects: listProjects() })
}

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  let body: { name?: string; dir?: string }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "тело запроса не JSON" }, { status: 400 })
  }
  if (typeof body.name !== "string" || typeof body.dir !== "string") {
    return NextResponse.json({ error: "нужны поля name и dir" }, { status: 400 })
  }

  const manager = getHubManager()
  try {
    // Валидация — ДО синка директорий: иначе несуществующая папка успела бы
    // попасть в allowedDirectories и перезапустить серверы впустую.
    validateProjectDir(body.dir)
    // Дальше порядок тоже важен: сначала фиксируем, была ли папка в списке, и
    // добавляем её; только потом создаём проект. Обратный порядок при падении
    // синка оставил бы проект без доступа к собственной папке.
    const { wasPreexisting } = await ensureDirAllowed(body.dir, manager)
    const project = createProject({ name: body.name, dir: body.dir, dirWasPreexisting: wasPreexisting })
    return NextResponse.json({ project })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
}
