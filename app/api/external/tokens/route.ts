import { NextResponse } from "next/server"
import { writeExternalTokens } from "@/lib/mcp-hub/config"
import { readHubConfig } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import { getHubManager } from "@/lib/mcp-hub/hub"
import type { HubSettingsSnapshot } from "@/lib/mcp-hub/settings-port"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { createExternalToken, LEGACY_TOKEN_ID, updateExternalToken, validateExternalTokenInput, type ExternalTokenInput } from "@/lib/mcp-hub/external/tokens"

export const dynamic = "force-dynamic"

/**
 * ARCH7 §2.3 (этап 7.4): токены внешних клиентов /api/mcp с профилями
 * доступа. GET — список; POST — новый токен (по умолчанию guarded);
 * PATCH {id, ...} — профиль, экономия, проекты, серверы; DELETE ?id= — удалить
 * (основной токен — только выключением авторизации).
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const auth = readHubConfig().auth
  return NextResponse.json({ enabled: auth?.enabled === true, tokens: auth?.tokens ?? [] })
}

/** Ответ после записи: хаб читает токены из снимка настроек (ARCH7 7.5), реакция — строка журнала. */
async function applied(before: HubSettingsSnapshot): Promise<Response> {
  const manager = getHubManager()
  await manager.applySettingsChange(["auth"], before)
  const auth = manager.settings().auth
  return NextResponse.json({ enabled: auth.enabled === true, tokens: auth.tokens ?? [] })
}

async function body(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json()
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const input = await body(request)
  const error = input ? validateExternalTokenInput(input) : "ожидается JSON-объект"
  if (error || !input) return NextResponse.json({ error }, { status: 400 })
  const token = createExternalToken(input as ExternalTokenInput)
  const before = getHubManager().settings()
  writeExternalTokens(tokens => [...tokens, token])
  return applied(before)
}

export async function PATCH(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const input = await body(request)
  if (!input || typeof input.id !== "string") return NextResponse.json({ error: "id должен быть строкой" }, { status: 400 })
  const { id, ...patch } = input
  const error = validateExternalTokenInput(patch)
  if (error) return NextResponse.json({ error }, { status: 400 })
  const before = getHubManager().settings()
  if (!(before.auth.tokens ?? []).some(token => token.id === id)) return NextResponse.json({ error: "токен не найден" }, { status: 404 })
  writeExternalTokens(tokens => tokens.map(token => (token.id === id ? updateExternalToken(token, patch as ExternalTokenInput) : token)))
  return applied(before)
}

export async function DELETE(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const id = new URL(request.url).searchParams.get("id")
  if (!id) return NextResponse.json({ error: "нужен параметр id" }, { status: 400 })
  if (id === LEGACY_TOKEN_ID) return NextResponse.json({ error: "основной токен удаляется выключением «Требовать Bearer-токен»" }, { status: 400 })
  const before = getHubManager().settings()
  writeExternalTokens(tokens => tokens.filter(token => token.id !== id))
  return applied(before)
}
