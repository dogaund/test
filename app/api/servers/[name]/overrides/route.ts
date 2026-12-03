import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * PATCH — оверрайд описания/скрытия инструмента (ТЗ этап 1, файл
 * .mcp-hub/tool-overrides.json — переживает обновление заводских описаний).
 * Body: { tool: string, description?: string | null, hidden?: boolean, reset?: boolean }
 *  - description: новый текст для модели (null/пусто — убрать оверрайд текста)
 *  - hidden: скрыть/показать инструмент
 *  - reset: сбросить оверрайд целиком к оригиналу
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { name } = await params
  const manager = getHubManager()
  manager.ensureStarted()

  let body: { tool?: unknown; description?: unknown; hidden?: unknown; reset?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }

  if (typeof body.tool !== "string" || body.tool.trim() === "") {
    return NextResponse.json({ error: "Не указан инструмент (tool)" }, { status: 400 })
  }
  const tool = body.tool

  try {
    if (body.reset === true) {
      manager.resetToolOverride(name, tool)
      return NextResponse.json(manager.getSnapshot())
    }

    if (body.description !== undefined && body.description !== null && typeof body.description !== "string") {
      return NextResponse.json({ error: "description должен быть строкой или null" }, { status: 400 })
    }
    if (body.hidden !== undefined && typeof body.hidden !== "boolean") {
      return NextResponse.json({ error: "hidden должен быть булевым" }, { status: 400 })
    }

    // Оригинал берём из живого снимка — он нужен для hash-детекции дрейфа.
    const snapshot = manager.getSnapshot()
    const server = snapshot.servers.find((s) => s.name === name)
    if (!server) return NextResponse.json({ error: `Сервер "${name}" не найден` }, { status: 404 })
    const toolInfo = server.tools.find((t) => t.name === tool)
    if (!toolInfo) return NextResponse.json({ error: `Инструмент "${tool}" не найден` }, { status: 404 })

    manager.setToolOverride(name, tool, {
      description: body.description as string | null | undefined,
      hidden: body.hidden as boolean | undefined,
      originalDescription: toolInfo.description ?? "",
    })
    return NextResponse.json(manager.getSnapshot())
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
