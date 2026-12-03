import { NextResponse } from "next/server"
import { getTunnelManager } from "@/lib/mcp-hub/tunnel"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Определяет порт, на котором реально работает хаб.
 * Host-заголовку доверяем только при прямом обращении к localhost —
 * за прокси (например, превью на *.vercel.run) он не отражает локальный порт.
 */
function detectPort(req: Request): number {
  const host = req.headers.get("host")
  if (host) {
    const match = host.match(/^(localhost|127\.0\.0\.1|\[::1\]):(\d+)$/i)
    if (match) {
      const parsed = Number.parseInt(match[2], 10)
      if (parsed > 0 && parsed < 65536) return parsed
    }
  }
  for (const key of ["PORT", "DEV_PORT"] as const) {
    const parsed = Number.parseInt(process.env[key] ?? "", 10)
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 65536) return parsed
  }
  return 3000
}

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  return NextResponse.json(getTunnelManager().getState())
}

export async function POST(req: Request) {
  const denied = await guardDashboardRequest(req)
  if (denied) return denied

  let body: { enabled?: boolean } = {}
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Некорректный JSON" }, { status: 400 })
  }

  if (typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "Поле enabled (boolean) обязательно" }, { status: 400 })
  }

  const manager = getTunnelManager()
  if (body.enabled) {
    manager.reset()
    const state = await manager.start(detectPort(req))
    return NextResponse.json(state)
  }
  return NextResponse.json(manager.stop())
}
