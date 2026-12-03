import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { randomUUID } from "node:crypto"
import { errorDiagnostics, runtimeDiagnostics } from "@/lib/mcp-hub/diagnostics"
export const dynamic = "force-dynamic"
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const id = randomUUID(), started = Date.now()
  try {
    const manager = getHubManager()
    manager.ensureStarted()
    const response = conditionalJson(request, { snapshot: manager.getSnapshot(), logs: { entries: manager.logger.list({ limit: 200 }) } })
    response.headers.set("X-Request-ID", id)
    manager.logger.debug("api", `request=${id} GET /api/dashboard status=${response.status} duration=${Date.now() - started}ms ${runtimeDiagnostics()}`)
    return response
  } catch (error) {
    try { getHubManager().logger.error("api", `request=${id} GET /api/dashboard duration=${Date.now() - started}ms ${runtimeDiagnostics()}\n${errorDiagnostics(error)}`) } catch { /* Keep the original failure. */ }
    return Response.json({ error: `Не удалось загрузить dashboard. Код ошибки: ${id}`, requestId: id }, { status: 500, headers: { "X-Request-ID": id } })
  }
}
