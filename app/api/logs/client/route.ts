import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getHubManager } from "@/lib/mcp-hub/hub"

export const runtime = "nodejs"

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  try {
    const body = await request.json() as { path?: unknown; error?: unknown }
    if (typeof body.path !== "string" || typeof body.error !== "string") return Response.json({ error: "Неверное сообщение" }, { status: 400 })
    const path = body.path.slice(0, 200).replace(/[?#].*$/, "")
    getHubManager().logger.error("client", `Запрос ${path}: ${body.error.slice(0, 2000)}`)
    return Response.json({ ok: true })
  } catch { return Response.json({ error: "Не удалось записать клиентскую ошибку" }, { status: 500 }) }
}
