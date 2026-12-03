import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { readProvidersConfig } from "@/lib/mcp-hub/delegate/providers-config"
import { readChatGptRateLimits } from "@/lib/mcp-hub/delegate/chatgpt-rate-limits"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const provider = readProvidersConfig().providers.find(item => item.id === "chatgpt-account" && item.accountAuth === "chatgpt")
  if (!provider || !provider.enabled) return Response.json({ state: "disconnected", data: null, fetchedAt: null }, { headers: { "cache-control": "no-store" } })
  const result = await readChatGptRateLimits(provider.useProxy !== false, new URL(request.url).searchParams.get("refresh") === "1")
  return Response.json(result, { headers: { "cache-control": "no-store" } })
}
