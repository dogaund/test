/**
 * Откат файла к baseline, снятому перед первой правкой в этом чате.
 * baseline-механизм — общий с делегатом (DelegateHost), ключ — agent_<chatId>.
 */

import type { NextRequest } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { appendMessage, getChat } from "@/lib/mcp-hub/agent/store"

export const runtime = "nodejs"

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  // Guard обязателен: откат пишет в файлы проекта.
  const denied = await guardDashboardRequest(req)
  if (denied) return denied
  const { id } = await ctx.params
  if (!getChat(id)) return Response.json({ error: "чат не найден" }, { status: 404 })
  let body: { path?: string }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: "ожидается JSON" }, { status: 400 })
  }
  if (!body.path) return Response.json({ error: "нужен path" }, { status: 400 })

  const host = getHubManager().getDelegateHost()
  if (!host.restoreBaseline) return Response.json({ error: "откат недоступен" }, { status: 501 })
  const result = host.restoreBaseline(`agent_${id}`, body.path)
  if (result !== "restored") {
    const reasons: Record<string, string> = {
      skipped_changed_externally: "файл изменён вне агента после правки — откат пропущен ради сохранности",
      unavailable: "для этого файла нет снятого слепка",
      error: "откат не удался",
    }
    return Response.json({ error: reasons[result] ?? result, result }, { status: 409 })
  }

  // След отката — в историю чата: и человеку видно, и агент в следующем ходе
  // не будет считать свою правку всё ещё применённой.
  appendMessage(id, {
    role: "system-note",
    text: `Файл откатан к состоянию до правок: ${body.path}`,
    at: Date.now(),
  })
  return Response.json({ ok: true, restored: result })
}
