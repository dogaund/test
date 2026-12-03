import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getRegistrySnapshotInfo, refreshRegistrySnapshot } from "@/lib/mcp-hub/delegate/models-registry"
import { getHubManager } from "@/lib/mcp-hub/hub"

export const dynamic = "force-dynamic"

/** Состояние снимка реестра models.dev — для плитки в настройках. */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  return conditionalJson(request, getRegistrySnapshotInfo())
}

/** Тянет свежий models.dev и сохраняет снимок в .mcp-hub/models-registry.json. */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  try {
    const result = await refreshRegistrySnapshot()
    // Re-normalize model controls against the refreshed catalogue immediately.
    getHubManager().getDelegateService().notifyConfigChanged()
    return NextResponse.json({ ok: true, ...result })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json(
      { error: `Не удалось обновить реестр models.dev: ${message}` },
      { status: 502 },
    )
  }
}
