import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { importApplicationState } from "@/lib/mcp-hub/backup-runtime"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  try {
    const body = await request.json()
    if (body.confirm !== true || typeof body.token !== "string") return Response.json({ error: "Подтвердите восстановление выбранной копии" }, { status: 400 })
    return Response.json({ ok: true, ...(await importApplicationState(body.token)) }, { headers: { "cache-control": "no-store" } })
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Не удалось восстановить состояние" }, { status: 409 })
  }
}
