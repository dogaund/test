import os from "node:os"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { availableMemoryMb, totalMemoryMb } from "@/lib/mcp-hub/system-memory"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const memory = process.memoryUsage()
  return Response.json({ pid: process.pid, memory, availableMb: availableMemoryMb(), totalMb: totalMemoryMb(), platform: os.platform(), at: Date.now() }, { headers: { "cache-control": "no-store" } })
}
