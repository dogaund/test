import { readHubConfig } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * GET /api/llm-providers — реестр LLM-воркеров с health-статусами и счётчиками
 * сессии (§4). Секреты не сериализуются: отдаётся только `apiKeyEnv` (имя) и
 * `keyPresent`. Также возвращаем `defaults` для форм UI.
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  return conditionalJson(request, {
    providers: service.listProvidersPublic(),
    proxyEnabled: readHubConfig().llmProxy.enabled,
    defaults: service.getConfig().defaults,
  })
}

/**
 * POST /api/llm-providers — добавить провайдера (§4). Тело — запись провайдера
 * по схеме §2.1. Валидация выполняется в сервисе; при дубле id запись
 * перезаписывается (upsert).
 */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }

  const result = service.upsertProvider(body)
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 })
  }
  return NextResponse.json({ provider: result.provider }, { status: 201 })
}
