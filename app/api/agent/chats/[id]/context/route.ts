import { agentSession } from "@/lib/mcp-hub/agent/wiring"
import { getChat } from "@/lib/mcp-hub/agent/store"

export const dynamic = "force-dynamic"

/**
 * GET — оценка контекста следующего хода: системный промпт, делегирование,
 * история, картинки, схемы инструментов и итог. Считается той же логикой,
 * что и аренда эндпоинта в session.loop (см. estimateContext), поэтому
 * счётчик в шапке чата согласован с реальными лимитами ротации.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  if (!getChat(id)) {
    return Response.json({ error: "чат не найден" }, { status: 404 })
  }
  try {
    const context = agentSession().estimateContext(id)
    if (!context) return Response.json({ error: "чат не найден" }, { status: 404 })
    return Response.json({ context })
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
