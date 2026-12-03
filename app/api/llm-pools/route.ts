import { conditionalJson } from "@/lib/mcp-hub/http-json"

import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * GET /api/llm-pools — пулы ротации (§5) с живыми агрегатами/статами эндпоинтов
 * плюс полный каталог эндпоинтов реестра (провайдер × модель × ключ) для дерева
 * выбора в UI. Секреты не сериализуются: только имена env и флаги наличия.
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  return conditionalJson(request, {
    pools: service.listPoolsPublic(),
    catalog: service.getEndpointCatalog(),
  })
}

// POST отсутствует намеренно: пулов ровно два и они системные («LLM воркеры» и
// «ROUTER»), создавать новые нельзя. Состав и настройки правит PATCH по id.
