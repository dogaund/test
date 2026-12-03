import fs from "node:fs"
import fsp from "node:fs/promises"
import { Readable } from "node:stream"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { exportApplicationState } from "@/lib/mcp-hub/backup-runtime"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  try {
    const body = await request.json()
    const result = await exportApplicationState({ projectFiles: body.projectFiles !== false, browser: body.browser })
    const input = fs.createReadStream(result.file)
    input.once("close", () => { void fsp.rm(result.directory, { recursive: true, force: true }) })
    const date = result.manifest.createdAt.replace(/[:.]/g, "-")
    return new Response(Readable.toWeb(input) as ReadableStream<Uint8Array>, { headers: {
      "content-type": "application/gzip",
      "content-disposition": `attachment; filename="mcp-hub-state-${date}.mcphub"`,
      "content-length": String((await fsp.stat(result.file)).size),
      "cache-control": "no-store",
    } })
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Не удалось создать копию" }, { status: 409 })
  }
}
