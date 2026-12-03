import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

const ALL_SOURCES = ["429", "headers", "declared"] as const
type LimitSource = (typeof ALL_SOURCES)[number]
const SCOPES = ["provider", "all-models"] as const
type LimitScope = (typeof SCOPES)[number]

/**
 * POST /api/llm-providers/[id]/reset-limits — сброс лимитов ПО ИСТОЧНИКАМ на трёх
 * уровнях (дропдаун «Удалить»). Тело запроса:
 *   { sources?: ("429"|"headers"|"declared")[], model?: string, scope?: "provider"|"all-models" }
 * - sources отсутствует/пустой → сброс ВСЕХ источников (легаси hard reset).
 * - "429"/"headers"/"declared" — какой источник стереть.
 * - scope="provider"   — только общий лимит провайдера (модели не трогаем).
 * - scope="all-models" — все модели, но НЕ провайдерский declared.
 * - model              — одна конкретная модель (модельный дропдаун).
 * - ничего из scope/model → всё сразу (легаси).
 * Возвращает { ok, cleared } — сколько размерностей затронуто.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  let sources: LimitSource[] = [...ALL_SOURCES]
  let model: string | undefined
  let scope: LimitScope | undefined
  try {
    const body = (await request.json().catch(() => ({}))) as {
      sources?: unknown
      model?: unknown
      scope?: unknown
    }
    if (Array.isArray(body.sources) && body.sources.length > 0) {
      sources = body.sources.filter((s): s is LimitSource => ALL_SOURCES.includes(s as LimitSource))
      if (sources.length === 0) {
        return NextResponse.json({ error: "unknown sources" }, { status: 400 })
      }
    }
    if (typeof body.model === "string" && body.model.length > 0) model = body.model
    if (typeof body.scope === "string" && SCOPES.includes(body.scope as LimitScope)) scope = body.scope as LimitScope
  } catch {
    // Пустое/битое тело — трактуем как полный сброс.
  }

  try {
    const result = service.resetLimitsBySource(id, { sources, model, scope })
    return NextResponse.json(result)
  } catch (err) {
    const message = err instanceof Error ? err.message : "reset-limits failed"
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
