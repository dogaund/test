import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getHubManager } from "@/lib/mcp-hub/hub"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  let body: unknown
  try { body = await request.json() }
  catch { return Response.json({ error: "Некорректное тело запроса" }, { status: 400 }) }
  if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "Некорректное тело запроса" }, { status: 400 })
  const value = body as Record<string, unknown>
  if (value.model !== undefined && (typeof value.model !== "string" || !value.model.trim() || value.model.length > 256)) return Response.json({ error: "Некорректная модель" }, { status: 400 })
  const { id } = await params
  try {
    const manager = getHubManager(); manager.ensureStarted()
    const result = manager.getDelegateService().unblockProvider(id, value.model as string | undefined)
    return Response.json(result, { status: result.ok ? 200 : 404, headers: { "cache-control": "no-store" } })
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : "Не удалось снять локальную блокировку" }, { status: 500, headers: { "cache-control": "no-store" } }) }
}
