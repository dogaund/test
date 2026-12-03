import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * PATCH /api/llm-pools/:id — частично обновить пул ротации (§5): имя, стратегия,
 * exploreRatio, sticky, warmupSuccesses, endpoints[]. Поля id и isDefault
 * фиксируются сервисом и не меняются через патч.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Ожидается JSON-объект патча" }, { status: 400 })
  }

  const result = service.updatePool(id, body as Record<string, unknown>)
  if (!result.ok) {
    const status = result.error.includes("не найден") ? 404 : 400
    return NextResponse.json({ error: result.error }, { status })
  }
  return NextResponse.json({ pool: result.pool })
}

// DELETE отсутствует намеренно: оба пула системные и не удаляются. Чтобы
// выключить оркестрацию, снимите тумблер пула ROUTER (PATCH enabled=false).
