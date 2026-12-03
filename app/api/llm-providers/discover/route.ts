import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * POST /api/llm-providers/discover — ad-hoc обнаружение моделей по ЧЕРНОВИКУ
 * провайдера (§2.6), БЕЗ сохранения и без требования «хотя бы одна модель».
 * Именно этот эндпоинт позволяет заполнить пустой список моделей при создании
 * нового провайдера: форме нечего сохранять, пока модели не обнаружены.
 *
 * Тело: `{ protocol?, baseUrl, apiKey?, apiKeyEnv?, known? }`.
 *  - `apiKey` — сырой секрет (используется разово для запроса /models, не хранится).
 *  - `known` — уже присутствующие в форме id (чтобы UI подсветил новые модели).
 * Ответ: ModelDiscoveryResult.
 */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  let body: Record<string, unknown> = {}
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    // Пустое тело — discoverModelsFromDraft вернёт ошибку про baseUrl.
  }

  const result = await service.discoverModelsFromDraft({
    protocol: body.protocol,
    baseUrl: body.baseUrl,
    apiKey: body.apiKey,
    apiKeyEnv: body.apiKeyEnv,
    known: body.known,
  })
  const status = result.ok ? 200 : 502
  return NextResponse.json(result, { status })
}
