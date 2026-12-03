import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { readHubUserSettings } from "../agent/core/policy/settings-snapshot"
import { redactSecrets } from "../log-export"

export const asResponseRecord = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
export interface MessagesFailure { code?: string; message: string; status: number }
const safeCode = (value: unknown) => (typeof value === "string" || typeof value === "number") && /^[a-z\d_.-]{1,80}$/i.test(String(value)) ? String(value) : undefined
export function safeProviderMessage(value: unknown, secrets: string[] = [], limit = 500): string {
  let text = typeof value === "string" ? value : "Провайдер отклонил запрос"
  for (const secret of secrets.filter(Boolean)) text = text.split(secret).join("[REDACTED]")
  return redactSecrets(text).replace(/(Bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
    .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:code|token|api_key|key|secret|password)=)[^\s&#]+/gi, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+\.[A-Za-z\d_-]+/g, "[REDACTED]").slice(0, limit)
}

/** Inspect protocol metadata, never model-generated text/tool arguments. */
export function messagesFailure(value: unknown, secrets: string[] = []): MessagesFailure | null {
  const root = asResponseRecord(value)
  if (!root) return null
  const queue: Array<{ item: Record<string, unknown>; depth: number }> = [{ item: root, depth: 0 }]
  const seen = new Set<object>()
  let fallback: MessagesFailure | null = null
  for (let i = 0; i < queue.length && i < 32; i++) {
    const { item, depth } = queue[i]
    if (seen.has(item)) continue
    seen.add(item)
    const error = asResponseRecord(item.error)
    const code = safeCode(error?.code ?? item.providerCode ?? error?.providerCode ?? item.error_code ?? item.code)
    const type = safeCode(error?.type ?? (item.type === "error" ? "error" : undefined))
    const rejected = item.type === "error" || !!error || typeof item.error === "string" || item.success === false ||
      !!code && !["0", "200", "PROVIDER_BUSINESS_ERROR"].includes(code)
    if (rejected && code !== "PROVIDER_BUSINESS_ERROR") {
      const standard: Record<string, number> = { authentication_error: 401, permission_error: 403, invalid_request_error: 400, not_found_error: 404, rate_limit_error: 429, overloaded_error: 529, api_error: 500 }
      const business: Record<string, { status: number; hint: string }> = {
        "1005": { status: 402, hint: "Z.ai отказал в квоте для этого запроса. Проверьте тариф, модель и её доступный остаток; это не означает нулевой остаток всего аккаунта." },
        "3001": { status: 400, hint: "Провайдер отклонил параметры запроса." },
        "3007": { status: 403, hint: "Проверка безопасности Z.ai отклонена; требуется действие на стороне сервиса." },
        "3008": { status: 429, hint: "Достигнут лимит одновременных запросов Start Plan." },
        "3009": { status: 429, hint: "Достигнут лимит одновременных запросов модели." },
        "3010": { status: 429, hint: "Достигнут лимит одновременных запросов модели." },
        "3012": { status: 403, hint: "Z.ai заблокировал запрос проверкой безопасности (unusual activity). Это не сетевая ошибка и не признак истёкшего токена. Автоматический повтор не выполняется; проверьте доступ в официальном ZCode." },
      }
      const entry = code && business[code]
      const message = safeProviderMessage(error?.message ?? error?.msg ?? item.providerMessage ?? item.msg ?? item.message ?? (typeof item.error === "string" ? item.error : undefined), secrets)
      const failure = { code: code ?? type, message: `${message}${entry ? ` ${entry.hint}` : ""}`, status: entry ? entry.status : standard[type ?? code ?? ""] ?? 400 }
      if (code && !["0", "200"].includes(code)) return failure
      fallback ??= failure
    }
    if (depth < 4) for (const key of ["error", "data", "response", "body", "context", "providerMetadata", "delta"]) {
      const nested = asResponseRecord(item[key]); if (nested) queue.push({ item: nested, depth: depth + 1 })
    }
  }
  return fallback
}

export interface MessagesDiagnostics {
  id: string; provider: string; model: string; protocol: "anthropic"; httpStatus?: number; contentType?: string; requestId?: string
  elapsedMs?: number; mode?: "json" | "sse"; inputMessages: number; inputTools: number; maxOutputTokens: number; requestBytes: number
  frames: number; invalidJson: number; dataBytes: number; events: Record<string, number>
  messageStart?: boolean; messageStop?: boolean; finishReason?: string; textChars?: number; thinkingChars?: number; toolCalls?: number
  providerCode?: string; outcome?: "ok" | "empty" | "error"; error?: string
  inputTokens?: number; outputTokens?: number; usageReported?: { input: boolean; output: boolean }
}
export function newMessagesDiagnostics(provider: string, model: string, request: { messages: unknown[]; tools?: unknown[]; max_tokens: unknown }, requestBytes: number): MessagesDiagnostics {
  return { id: randomUUID(), provider, model, protocol: "anthropic", inputMessages: request.messages.length, inputTools: request.tools?.length ?? 0, maxOutputTokens: Number(request.max_tokens) || 0, requestBytes, frames: 0, invalidJson: 0, dataBytes: 0, events: {} }
}
export function writeMessagesDiagnostics(report: MessagesDiagnostics): void {
  try {
    const settings = readHubUserSettings().logging
    if (settings?.enabled === false) return
    const level = report.outcome === "error" ? "error" : report.outcome === "empty" ? "warn" : "debug"
    const ranks = { debug: 0, info: 1, warn: 2, error: 3 }
    if (ranks[level] < ranks[settings?.level ?? "info"]) return
    const file = path.join(process.cwd(), "logging.log")
    if (fs.existsSync(file) && fs.statSync(file).size > 20 * 1024 * 1024) fs.renameSync(file, file + ".previous")
    fs.appendFileSync(file, `${new Date().toISOString()} ${level.toUpperCase()} [llm-response] ${JSON.stringify(report)}\n`, { mode: 0o600 })
  } catch { /* Diagnostics never replace a provider response. */ }
}
