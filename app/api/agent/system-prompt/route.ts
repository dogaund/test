import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { writeAgentSystemPrompt } from "@/lib/mcp-hub/config"
import { readHubUserSettings } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import { DEFAULT_AGENT_SYSTEM_PROMPT, effectiveAgentSystemPrompt, validateAgentSystemPrompt } from "@/lib/mcp-hub/agent/system-prompt"

export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const saved = readHubUserSettings().agentSystemPrompt
  return Response.json({ prompt: effectiveAgentSystemPrompt(saved), defaultPrompt: DEFAULT_AGENT_SYSTEM_PROMPT, customized: saved != null }, { headers: { "Cache-Control": "no-store" } })
}

export async function PATCH(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  try {
    const body = await request.json() as { prompt?: unknown }
    if (!body || !("prompt" in body)) throw new Error("Укажите системный промпт или null для сброса")
    const prompt = validateAgentSystemPrompt(body.prompt)
    writeAgentSystemPrompt(prompt)
    return Response.json({ prompt: effectiveAgentSystemPrompt(prompt), defaultPrompt: DEFAULT_AGENT_SYSTEM_PROMPT, customized: prompt !== null }, { headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 })
  }
}
