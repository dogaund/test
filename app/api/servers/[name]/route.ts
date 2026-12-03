import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

export async function POST(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { name } = await params
  const manager = getHubManager()
  // Per-server actions only require the hub to have started — don't block
  // user actions behind the initial ~30s health-check.
  manager.ensureStarted()

  let action: string
  try {
    const body = (await request.json()) as { action?: string }
    action = body.action ?? ""
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }

  try {
    switch (action) {
      case "reconnect":
        await manager.reconnectServer(name)
        break
      case "disconnect":
        await manager.disconnectServer(name)
        break
      case "enable":
        await manager.setServerEnabled(name, true)
        break
      case "disable":
        await manager.setServerEnabled(name, false)
        break
      default:
        return NextResponse.json({ error: `Неизвестное действие: "${action}"` }, { status: 400 })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 404 })
  }

  return NextResponse.json(manager.getSnapshot())
}
