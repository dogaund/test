import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/** Resets all user settings to factory defaults (mcp-servers.json). */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  try {
    const manager = getHubManager()
    manager.ensureStarted()
    await manager.resetToDefaults()
    return NextResponse.json(manager.getSnapshot())
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: `Не удалось сбросить настройки: ${message}` }, { status: 500 })
  }
}
