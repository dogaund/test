import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * POST /api/llm-providers/[id]/probe — health-probe провайдера (§3.1/§4):
 * дешёвый запрос в 1 токен. Обновляет circuit breaker и возвращает статус.
 *
 * Необязательное тело `{ model?, keyId? }` проверяет конкретную пару
 * «модель × ключ» — так UI умеет пинговать каждую модель провайдера отдельно
 * (§ротация, per-model probe). Без тела берётся первая enabled-модель и ключ.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  let opts: { model?: string; keyId?: string } | undefined
  try {
    const body = (await request.json()) as Record<string, unknown>
    opts = {
      model: typeof body?.model === "string" ? body.model : undefined,
      keyId: typeof body?.keyId === "string" ? body.keyId : undefined,
    }
  } catch {
    // Пустое/невалидное тело — probe провайдера целиком.
    opts = undefined
  }

  const result = await service.probeProvider(id, opts)
  return NextResponse.json(result)
}
