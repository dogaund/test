import { conditionalJson } from "@/lib/mcp-hub/http-json"
/**
 * Снимок активности агента для индикаторов сайдбара.
 *
 * Один запрос вместо опроса каждого чата: сайдбару нужно знать, у каких папок
 * и строк крутить индикатор, а ходов в хабе единицы. Статусы сверяются с
 * реестром идущих ходов — иначе «running», оставшийся в файле после
 * перезапуска процесса, светился бы вечно.
 */


import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { agentSession } from "@/lib/mcp-hub/agent/wiring"
import { collectActivity } from "@/lib/mcp-hub/agent/store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const svc = agentSession()
  return conditionalJson(request, collectActivity((chatId) => svc.isRunning(chatId)))
}
