import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * POST /api/llm-providers/[id]/discover-limits — каскад автозаполнения лимитов:
 * сперва выделенный limits-API провайдера (где есть, напр. OpenAI), затем
 * заголовки ответа через пробы моделей. Возвращает { apiPerModel, headerPerModel }
 * (лимиты по каждой модели) для префилла полей лимитов в UI. Ручной ввод не
 * затирается — это делает клиент, показывая источник каждой размерности.
 *
 * Тело `{ keyId?, models? }`:
 * - keyId  — конкретный ключ; без него берётся первый доступный.
 * - models — Д73: ограничить пробы указанными моделями (кнопка «Обновить» у одной
 *   модели); без него пробуются все включённые модели провайдера.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  let keyId: string | undefined
  let models: string[] | undefined
  try {
    const body = (await request.json()) as Record<string, unknown>
    keyId = typeof body?.keyId === "string" ? body.keyId : undefined
    if (Array.isArray(body?.models)) {
      const list = body.models.filter((m): m is string => typeof m === "string" && m.length > 0)
      if (list.length > 0) models = list
    }
  } catch {
    keyId = undefined
  }

  try {
    const result = await service.discoverProviderLimits(id, { keyId, probeHeaders: true, models })
    return NextResponse.json(result)
  } catch (err) {
    const message = err instanceof Error ? err.message : "discover-limits failed"
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
