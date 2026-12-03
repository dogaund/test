import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { readSystemProxy } from "@/lib/mcp-hub/delegate/system-proxy"
import { proxyUrlForRequest } from "@/lib/mcp-hub/delegate/llm-api-proxy"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** Show safe endpoints only: never return registry contents or credentials. */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const headers = { "Cache-Control": "no-store" }
  try {
    const snapshot = await readSystemProxy()
    if (!snapshot.enabled && snapshot.automatic) throw Error("PAC/WPAD пока не поддерживается. Укажите HTTP/SOCKS-адрес вручную.")
    if (snapshot.enabled && !snapshot.server) throw Error("Системный прокси включён, но его адрес не задан.")
    const routes = snapshot.enabled ? ["https", "http"].map(protocol => {
      try {
        const url = new URL(proxyUrlForRequest(snapshot.server, `${protocol}://example.com`))
        return `${protocol.toUpperCase()}: ${url.protocol}//${url.host}`
      } catch { return `${protocol.toUpperCase()}: прокси не задан или адрес некорректен` }
    }) : []
    return NextResponse.json({ source: snapshot.source, enabled: snapshot.enabled, routes }, { headers })
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Не удалось определить системный прокси" }, { status: 503, headers })
  }
}
