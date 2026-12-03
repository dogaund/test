import { createHash } from "node:crypto"
import { chatGptAccess, hasChatGptSession, chatGptSessionFingerprint } from "./chatgpt-auth"
import { llmApiFetch } from "./llm-api-proxy"

// Same usage source as Codex BackendClient behind account/rateLimits/read.
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
export interface AccountQuotaWindow { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null }
export interface AccountQuotaBucket { limitId: string; limitName: string; model: string | null; primary: AccountQuotaWindow | null; secondary: AccountQuotaWindow | null }
export interface AccountQuotaData { planType: string | null; ordinaryUsageAllowed: boolean | null; buckets: AccountQuotaBucket[] }
export interface AccountQuotaResult { state: "ready" | "stale" | "error" | "disconnected"; data: AccountQuotaData | null; fetchedAt: number | null; error?: string }
type ObjectValue = Record<string, unknown>
const object = (value: unknown): ObjectValue => value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {}
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const name = (value: unknown, fallback: string) => typeof value === "string" && value.trim() ? value.slice(0, 100) : fallback

function windowData(value: unknown, now: number): AccountQuotaWindow | null {
  const w = object(value)
  if (!finite(w.used_percent) || w.used_percent < 0) return null
  return {
    usedPercent: w.used_percent,
    windowDurationMins: finite(w.limit_window_seconds) && w.limit_window_seconds > 0 ? w.limit_window_seconds / 60 : null,
    resetsAt: finite(w.reset_at) && w.reset_at > 0 ? w.reset_at : finite(w.reset_after_seconds) && w.reset_after_seconds >= 0 ? Math.floor(now / 1000) + w.reset_after_seconds : null,
  }
}
export function normalizeChatGptRateLimits(value: unknown, now = Date.now()): AccountQuotaData {
  const payload = object(value), main = object(payload.rate_limit)
  const bucket = (id: string, label: string, model: string | null, details: ObjectValue): AccountQuotaBucket => ({
    limitId: id, limitName: label, model, primary: windowData(details.primary_window, now), secondary: windowData(details.secondary_window, now),
  })
  const buckets = [bucket("codex", "ChatGPT", null, main)]
  if (Array.isArray(payload.additional_rate_limits)) for (const item of payload.additional_rate_limits.slice(0, 16)) {
    const extra = object(item)
    // Backend additional buckets wrap their windows in rate_limit (details in Rust).
    const details = object(extra.rate_limit ?? extra.details)
    buckets.push(bucket(name(extra.limit_id ?? extra.limit_name, `additional-${buckets.length}`), name(extra.limit_name, "Дополнительная квота"), typeof extra.normal_model_slug === "string" ? extra.normal_model_slug.slice(0, 120) : null, details))
  }
  const available = buckets.filter(item => item.primary || item.secondary)
  if (!available.length) throw Error("Сервис не вернул данные об окнах лимита")
  return { planType: typeof payload.plan_type === "string" ? payload.plan_type.slice(0, 50) : null, ordinaryUsageAllowed: typeof main.allowed === "boolean" ? main.allowed : null, buckets: available }
}

type Cached = { data: AccountQuotaData | null; fetchedAt: number | null; attemptedAt: number; retryAt: number; error?: string; task?: Promise<AccountQuotaResult> }
const cache = new Map<string, Cached>()
export function clearChatGptRateLimitCache() { cache.clear() }
function result(entry: Cached): AccountQuotaResult {
  return { state: entry.error ? entry.data ? "stale" : "error" : "ready", data: entry.data, fetchedAt: entry.fetchedAt, ...(entry.error ? { error: entry.error } : {}) }
}
async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw Error("Сервис вернул пустой ответ")
  const chunks: Uint8Array[] = []; let size = 0
  try {
    while (true) {
      const chunk = await reader.read(); if (chunk.done) break
      size += chunk.value.length
      if (size > 512 * 1024) throw Error("Ответ лимитов слишком большой")
      chunks.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } finally { await reader.cancel().catch(() => {}) }
}

export async function readChatGptRateLimits(useProxy = true, force = false): Promise<AccountQuotaResult> {
  if (!hasChatGptSession()) return { state: "disconnected", data: null, fetchedAt: null, error: "Аккаунт ChatGPT не подключён" }
  let auth: Awaited<ReturnType<typeof chatGptAccess>>
  try { auth = await chatGptAccess(useProxy) }
  catch { return { state: "error", data: null, fetchedAt: null, error: "Не удалось обновить сессию ChatGPT. Проверьте вход и соединение." } }
  const identity = createHash("sha256").update(`${auth.accountId ?? ""}\0${auth.token}`).digest("hex")
  if (chatGptSessionFingerprint() !== identity) return { state: "error", data: null, fetchedAt: null, error: "Сессия ChatGPT изменилась. Обновите лимиты." }
  const key = `${identity}:${useProxy}`
  let entry = cache.get(key)
  if (entry?.task) return entry.task
  const now = Date.now()
  if (entry && now < entry.retryAt && (!force || entry.error || now - entry.attemptedAt < 10_000)) return result(entry)
  if (!entry) {
    entry = { data: null, fetchedAt: null, attemptedAt: now, retryAt: 0 }
    cache.set(key, entry)
    while (cache.size > 4) cache.delete(cache.keys().next().value!)
  }
  const current = entry
  current.attemptedAt = now
  current.task = (async () => {
    try {
      const headers: Record<string, string> = { authorization: `Bearer ${auth.token}`, accept: "application/json", originator: "mcp-hub" }
      if (auth.accountId) headers["ChatGPT-Account-Id"] = auth.accountId
      if (auth.residency) headers["x-openai-internal-codex-residency"] = auth.residency
      const response = await llmApiFetch(USAGE_URL, { method: "GET", headers, signal: AbortSignal.timeout(8000), redirect: "error" }, useProxy)
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw Error(`Не удалось получить лимиты ChatGPT: HTTP ${response.status}`)
      }
      const payload = await boundedJson(response)
      if (chatGptSessionFingerprint() !== identity) throw Error("Сессия ChatGPT изменилась")
      const returnedAccount = object(payload).account_id
      if (auth.accountId && typeof returnedAccount === "string" && returnedAccount && returnedAccount !== auth.accountId) throw Error("Сервис вернул лимиты другого аккаунта")
      current.data = normalizeChatGptRateLimits(payload)
      current.fetchedAt = Date.now(); current.error = undefined; current.retryAt = Date.now() + 30_000
    } catch (error) {
      // Do not copy network errors, response bodies or credentials into browser data.
      current.error = error instanceof Error && /^(Не удалось получить лимиты ChatGPT: HTTP \d{3}|Сервис (?:не вернул данные об окнах лимита|вернул лимиты другого аккаунта))$/.test(error.message) ? error.message : "Не удалось получить лимиты ChatGPT. Проверьте соединение и вход."
      if (current.error === "Сервис вернул лимиты другого аккаунта" || chatGptSessionFingerprint() !== identity) { current.data = null; current.fetchedAt = null }
      current.retryAt = Date.now() + 60_000
    }
    return result(current)
  })().finally(() => { current.task = undefined })
  return current.task
}
