import { Readable } from "node:stream"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { inspectStateBackup, discardStateBackup } from "@/lib/mcp-hub/state-backup"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  if (!request.body) return Response.json({ error: "Выберите файл резервной копии" }, { status: 400 })
  try {
    const result = await inspectStateBackup(Readable.fromWeb(request.body as import("node:stream/web").ReadableStream))
    return Response.json(result, { headers: { "cache-control": "no-store" } })
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Не удалось проверить копию" }, { status: 400 })
  }
}

export async function DELETE(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const body = await request.json().catch(() => ({}))
  if (typeof body.token === "string") await discardStateBackup(body.token)
  return Response.json({ ok: true })
}
