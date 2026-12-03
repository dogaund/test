import { readProvidersConfig } from "@/lib/mcp-hub/delegate/providers-config"
import { llmApiConnectionInfo } from "@/lib/mcp-hub/delegate/llm-api-proxy"
import { ChatGptAuthError } from "@/lib/mcp-hub/delegate/chatgpt-auth-errors"
import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { chatGptLoginStatus, disconnectChatGpt, hasChatGptSession, startChatGptLogin } from "@/lib/mcp-hub/delegate/chatgpt-auth"

export const dynamic = "force-dynamic"
function isChatGptProxyEnabled() { return readProvidersConfig().providers.find(provider => provider.id === "chatgpt-account")?.useProxy !== false }
function connection() { return llmApiConnectionInfo("https://auth.openai.com", isChatGptProxyEnabled()) }


function registerAccountProvider() {
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()
  const existing = service.getConfig().providers.find((p) => p.id === "chatgpt-account")
  if (existing) {
    if (existing.accountAuth !== "chatgpt") throw new Error("ID chatgpt-account уже занят другим провайдером")
    return
  }
  const saved = service.upsertProvider({
    id: "chatgpt-account", label: "ChatGPT (веб-вход)", protocol: "openai", accountAuth: "chatgpt",
    baseUrl: "https://chatgpt.com/backend-api/codex", model: "gpt-5.4",
    models: [{ id: "gpt-5.4", enabled: true }, { id: "gpt-5.4-mini", enabled: true }],
    apiKeyEnv: "", keys: [], enabled: true, freeTokens: true,
    probes: { enabled: false, intervalMinutes: 60 },
    capabilities: { vision: "none", toolCalling: "native", maxContextTokens: 128000, maxOutputTokens: 8192 },
    limits: { requestTimeoutMs: 120000, maxConcurrent: 2, rpm: 0 },
  })
  if (!saved.ok) throw new Error(saved.error)
}

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const body = await request.json().catch(() => ({})) as { action?: string }
  if (body.action === "import") {
    if (!hasChatGptSession()) return NextResponse.json({ error: "Сначала войдите в ChatGPT" }, { status: 400 })
    try { registerAccountProvider(); return NextResponse.json({ status: "connected" }) }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Ошибка подключения" }, { status: 500 }) }
  }
  if (body.action !== undefined && body.action !== "login") return NextResponse.json({ error: "Неизвестная команда" }, { status: 400 })
  try { return NextResponse.json(await startChatGptLogin(isChatGptProxyEnabled())) }
  catch (error) {
    const message = error instanceof Error ? error.message : "Ошибка входа"
    const manager = getHubManager(); manager.ensureStarted()
    manager.logger.error("chatgpt-auth", message)
    return NextResponse.json({ error: message, ...(error instanceof ChatGptAuthError ? { details: error.details } : {}) }, { status: 502 })
  }
}

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const status = await chatGptLoginStatus()
  if (status.justConnected) {
    try { registerAccountProvider() }
    catch (error) { return NextResponse.json({ status: "error", error: error instanceof Error ? error.message : "Ошибка создания провайдера" }, { status: 500 }) }
  }
  if (status.status === "error") {
    const manager = getHubManager(); manager.ensureStarted()
    manager.logger.error("chatgpt-auth", status.error ?? "Ошибка входа")
  }
  try { return NextResponse.json({ ...status, connection: await connection() }) }
  catch (error) { return NextResponse.json({ ...status, connection: { mode: "error", label: error instanceof Error ? error.message : "Проверьте настройки прокси" } }) }
}

export async function DELETE(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  if (!hasChatGptSession()) return NextResponse.json({ status: "idle" })
  disconnectChatGpt()
  return NextResponse.json({ status: "idle" })
}
