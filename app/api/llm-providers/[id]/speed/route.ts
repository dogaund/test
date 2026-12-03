import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * GET /api/llm-providers/[id]/speed?model=<id>&hours=<n>
 * Временной ряд замеров скорости (пробы + реальные задачи) для одной модели
 * провайдера — источник данных для графика в карточке. Возвращает точки по
 * возрастанию времени: { at, keyId, kind, ok, tps }.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const url = new URL(request.url)
  const model = url.searchParams.get("model")?.trim()
  if (!model) {
    return NextResponse.json({ error: "Не указан параметр model" }, { status: 400 })
  }

  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  const provider = service.getConfig().providers.find((p) => p.id === id)
  if (!provider) {
    return NextResponse.json({ error: `Провайдер "${id}" не найден` }, { status: 404 })
  }

  // Явные границы окна (произвольный период) имеют приоритет над `hours`.
  const fromParam = Number(url.searchParams.get("from"))
  const toParam = Number(url.searchParams.get("to"))
  let from: number
  let to: number | undefined
  if (Number.isFinite(fromParam) && fromParam > 0) {
    from = fromParam
    to = Number.isFinite(toParam) && toParam > 0 ? toParam : undefined
  } else {
    // Пресеты (час/день/неделя/месяц/год) приходят как `hours`; по умолчанию — сутки.
    const hoursRaw = Number(url.searchParams.get("hours") ?? "24")
    const hours = Number.isFinite(hoursRaw) ? Math.min(Math.max(hoursRaw, 1), 24 * 366) : 24
    from = Date.now() - hours * 60 * 60 * 1000
    to = undefined
  }

  const samples = service.modelSpeedTimeline(id, model, { from, to, limit: 20000 })
  return NextResponse.json({ model, from, to: to ?? Date.now(), samples })
}
