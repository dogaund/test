import { conditionalJson } from "@/lib/mcp-hub/http-json"

import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * GET /api/delegate/stats — журнал свитчей эндпоинтов с причинами (§3.3) и
 * временной ряд скорости генерации (TPS) завершённых задач (§6.3) для вкладки
 * «Статистика». Секреты не сериализуются: только id провайдеров/моделей/ключей.
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  return conditionalJson(request, service.getDelegateStats())
}
