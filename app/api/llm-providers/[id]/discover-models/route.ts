import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * POST /api/llm-providers/[id]/discover-models — авто-обнаружение моделей,
 * доступных ключу провайдера (§discovery). Обращается к стандартному эндпоинту
 * списка моделей: GET /models (OpenAI-совместимые) или GET /v1/models
 * (Anthropic). Размер контекста возвращается лишь если сервер его отдал.
 *
 * Необязательное тело `{ keyId? }` — каким ключом пула делать запрос
 * (по умолчанию первый пригодный). Ответ: ModelDiscoveryResult с полем `known`
 * (уже присутствующие в конфиге id), чтобы UI подсветил новые модели.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  let keyId: string | undefined
  let probeLimits = false
  try {
    const body = (await request.json()) as Record<string, unknown>
    if (typeof body?.keyId === "string") keyId = body.keyId
    // §2.6 п.2/п.5: явный запрос начального замера лимитов включёнными моделями.
    if (body?.probeLimits === true) probeLimits = true
  } catch {
    // Пустое тело — используем первый пригодный ключ.
  }

  const result = await service.discoverProviderModels(id, keyId)
  // Начальный замер лимитов (§2.6 п.2) — фоном, не задерживая ответ дискавери:
  // последовательные пробы с паузой заполнят профиль пар x-ratelimit-заголовками.
  if (result.ok && probeLimits) {
    void service.initialLimitProbe(id, { keyId }).catch(() => {})
  }
  const status = result.ok ? 200 : 502
  return NextResponse.json(result, { status })
}
