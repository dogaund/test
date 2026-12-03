import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { NextResponse } from "next/server"

import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { randomUUID } from "node:crypto"
import { errorDiagnostics, runtimeDiagnostics } from "@/lib/mcp-hub/diagnostics"

export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const id = randomUUID()
  const started = Date.now()
  try {
    const manager = getHubManager()
    manager.ensureStarted()
    const response = conditionalJson(request, manager.getSnapshot())
    response.headers.set("X-Request-ID", id)
    manager.logger.debug("api", `request=${id} GET /api/servers status=${response.status} duration=${Date.now() - started}ms ${runtimeDiagnostics()}`)
    return response
  } catch (error) {
    try { getHubManager().logger.error("api", `request=${id} GET /api/servers duration=${Date.now() - started}ms ${runtimeDiagnostics()}\n${errorDiagnostics(error)}`) } catch { /* Diagnostic failure must not hide the API error. */ }
    return NextResponse.json({ error: `Не удалось загрузить состояние хаба. Код ошибки: ${id}`, requestId: id }, { status: 500, headers: { "X-Request-ID": id } })
  }
}
