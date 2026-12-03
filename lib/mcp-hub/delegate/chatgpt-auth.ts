import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { getHubHome } from "../cache-dir"
import { chatGptResponseError } from "./chatgpt-auth-errors"
import { fetchChatGptAuth as authFetch } from "./auth-network-diagnostics"
import { llmApiConnectionInfo } from "./llm-api-proxy"

// Device authorization works when the dashboard and the user's browser run on different machines.
// This is the public client and device flow used by OpenCode's ChatGPT connection.
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const ISSUER = "https://auth.openai.com"
const FLOW_TTL_MS = 5 * 60_000

interface Tokens { access_token: string; refresh_token: string; id_token?: string; expires_in?: number }
interface Session { access: string; refresh: string; expires: number; accountId?: string }
interface Pending { useProxy: boolean; deviceId: string; code: string; nextPoll: number; interval: number; expires: number; error?: string }
let pending: Pending | null = null
let refreshPromise: Promise<Session> | null = null

export function chatGptAuthBusy(): boolean { return refreshPromise !== null }
export function resetChatGptAuthAfterRestore(): void { pending = null; refreshPromise = null }

function sessionFile() { return path.join(getHubHome(), "chatgpt-auth.local.json") }

function readSession(): Session | null {
  try {
    const file = JSON.parse(fs.readFileSync(sessionFile(), "utf8")) as Session
    return typeof file.access === "string" && typeof file.refresh === "string" &&
      Number.isFinite(file.expires) ? file : null
  } catch { return null }
}

function saveSession(session: Session) {
  const file = sessionFile()
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally { try { fs.unlinkSync(tmp) } catch { /* already renamed */ } }
}

function accountId(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as Record<string, unknown>
    const nested = payload["https://api.openai.com/auth"] as Record<string, unknown> | undefined
    const id = payload.chatgpt_account_id ?? nested?.chatgpt_account_id
    return typeof id === "string" ? id : undefined
  } catch { return undefined }
}

function makeSession(tokens: Tokens, previous?: Session): Session {
  if (!tokens.access_token || !(tokens.refresh_token || previous?.refresh)) throw new Error("Ответ авторизации не содержит токены")
  return {
    access: tokens.access_token,
    refresh: tokens.refresh_token || previous!.refresh,
    expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    accountId: accountId(tokens.id_token ?? tokens.access_token) ?? previous?.accountId,
  }
}

export function hasChatGptSession(): boolean { return readSession() !== null }
export function chatGptSessionFingerprint(): string | null {
  const session = readSession()
  return session ? createHash("sha256").update(`${session.accountId ?? ""}\0${session.access}`).digest("hex") : null
}
export function disconnectChatGpt() { pending = null; try { fs.unlinkSync(sessionFile()) } catch { /* already removed */ } }


export async function startChatGptLogin(useProxy = true) {
  pending = null
  const response = await authFetch(`${ISSUER}/api/accounts/deviceauth/usercode`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID }),
  }, useProxy)
  if (!response.ok) throw await chatGptResponseError(response, "начало входа", (await llmApiConnectionInfo(ISSUER, useProxy)).label)
  const data = await response.json() as { device_auth_id?: string; user_code?: string; interval?: string }
  if (!data.device_auth_id || !data.user_code) throw new Error("Неверный ответ сервера авторизации")
  const interval = Math.max(3, Number(data.interval) || 5) * 1000
  pending = { useProxy, deviceId: data.device_auth_id, code: data.user_code, nextPoll: Date.now() + interval,
    interval, expires: Date.now() + FLOW_TTL_MS }
  return { url: `${ISSUER}/codex/device`, code: data.user_code, expires: pending.expires, connection: await llmApiConnectionInfo(ISSUER, useProxy) }
}

export async function chatGptLoginStatus(): Promise<{ status: "connected" | "waiting" | "idle" | "error"; error?: string; justConnected?: boolean }> {
  if (!pending) return { status: hasChatGptSession() ? "connected" : "idle" }
  const current = pending
  if (Date.now() >= current.expires) { pending = null; return { status: "error", error: "Время авторизации истекло" } }
  if (Date.now() < current.nextPoll) return { status: "waiting" }
  current.nextPoll = Date.now() + current.interval + 3000
  try {
    const response = await authFetch(`${ISSUER}/api/accounts/deviceauth/token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_auth_id: current.deviceId, user_code: current.code }),
    }, current.useProxy)
    if (pending !== current) return { status: hasChatGptSession() ? "connected" : "idle" }
    if (response.status === 403 || response.status === 404) {
      const error = await chatGptResponseError(response, "ожидание подтверждения", (await llmApiConnectionInfo(ISSUER, current.useProxy)).label)
      if (error.details.kind === "challenge" || error.details.kind === "region" || error.details.kind === "device_disabled") throw error
      return { status: "waiting" }
    }
    if (!response.ok) throw await chatGptResponseError(response, "подтверждение входа", (await llmApiConnectionInfo(ISSUER, current.useProxy)).label)
    const data = await response.json() as { authorization_code?: string; code_verifier?: string }
    if (!data.authorization_code || !data.code_verifier) throw new Error("Неверный ответ сервера авторизации")
    const tokenResponse = await authFetch(`${ISSUER}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: data.authorization_code,
        redirect_uri: `${ISSUER}/deviceauth/callback`, client_id: CLIENT_ID,
        code_verifier: data.code_verifier }),
    }, current.useProxy)
    if (!tokenResponse.ok) throw await chatGptResponseError(tokenResponse, "обмен кода на токен", (await llmApiConnectionInfo(ISSUER, current.useProxy)).label)
    const tokens = await tokenResponse.json() as Tokens
    if (pending !== current) return { status: hasChatGptSession() ? "connected" : "idle" }
    saveSession(makeSession(tokens))
    pending = null
    return { status: "connected", justConnected: true }
  } catch (error) {
    if (pending !== current) return { status: hasChatGptSession() ? "connected" : "idle" }
    pending = null
    return { status: "error", error: error instanceof Error ? error.message : "Ошибка авторизации" }
  }
}

export async function chatGptAccess(useProxy = true): Promise<{ token: string; accountId?: string; residency?: string }> {
  let session = readSession()
  if (!session) throw new Error("Войдите в ChatGPT в настройках LLM-провайдеров")
  if (session.expires - Date.now() < 5 * 60_000) {
    refreshPromise ??= (async () => {
      const res = await authFetch(`${ISSUER}/oauth/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: session!.refresh, client_id: CLIENT_ID }),
      }, useProxy)
      if (!res.ok) throw await chatGptResponseError(res, "обновление сессии", (await llmApiConnectionInfo(ISSUER, useProxy)).label)
      const next = makeSession(await res.json() as Tokens, session!)
      saveSession(next)
      return next
    })().finally(() => { refreshPromise = null })
    session = await refreshPromise
  }
  let residency: string | undefined
  try {
    const claims = JSON.parse(Buffer.from(session.access.split(".")[1], "base64url").toString()) as Record<string, unknown>
    const auth = claims["https://api.openai.com/auth"] as Record<string, unknown> | undefined
    const value = auth?.chatgpt_compute_residency ?? claims.chatgpt_compute_residency
    if (typeof value === "string" && value !== "no_constraint") residency = value
  } catch { /* optional claim */ }
  return { token: session.access, accountId: session.accountId, residency }
}
