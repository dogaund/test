export class ChatGptAuthError extends Error {
  constructor(message: string, readonly details: { stage: string; status: number; kind: string; requestId?: string; connection: string; code?: string }) {
    super(message)
    this.name = "ChatGptAuthError"
  }
}

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < 16384) {
      const next = await reader.read()
      if (next.done) break
      const part = next.value.subarray(0, 16384 - size)
      chunks.push(part); size += part.length
    }
  } finally { await reader.cancel().catch(() => {}) }
  return Buffer.concat(chunks).toString("utf8")
}

export async function chatGptResponseError(response: Response, stage: string, connection: string): Promise<ChatGptAuthError> {
  const text = await boundedText(response)
  let code = ""
  try {
    const body = JSON.parse(text)
    const value = body.error?.code ?? body.error?.type ?? body.code ?? (typeof body.error === "string" ? body.error : "")
    if (typeof value === "string" && /^[a-z_]{1,80}$/i.test(value)) code = value
  } catch { /* HTML error pages are classified without copying their content. */ }
  let kind = "http", hint = "Сервер авторизации отклонил запрос."
  if (response.status === 407) { kind = "proxy_auth"; hint = "Прокси требует авторизацию. Проверьте его логин и пароль." }
  else if (response.headers.get("cf-mitigated") === "challenge" || /<html[^>]*|<!doctype html/i.test(text) && /cloudflare|just a moment|challenge-platform/i.test(text)) {
    kind = "challenge"; hint = "Сервер вернул проверку браузера Cloudflare. Этот ответ нельзя пройти запросом из хаба; проверьте доступность сервиса через выбранное соединение."
  } else if (/country|region|territory/i.test(code)) { kind = "region"; hint = "Сервис сообщил об ограничении для региона текущего соединения." }
  else if (/device.*(?:disabled|not_enabled)|(?:disabled|not_enabled).*device/i.test(code)) {
    kind = "device_disabled"; hint = "Включите вход по коду устройства в настройках безопасности ChatGPT или разрешениях рабочего пространства."
  } else if (response.status === 403) {
    kind = "forbidden"; hint = "Причина запрета не указана. Проверьте разрешение входа по коду устройства в ChatGPT и доступность сервиса через выбранное соединение. Сам по себе HTTP 403 не означает отказ прокси."
  }
  const rawId = response.headers.get("x-request-id") ?? response.headers.get("request-id") ?? response.headers.get("cf-ray")
  const requestId = rawId && /^[a-z0-9_.:-]{1,128}$/i.test(rawId) ? rawId : undefined
  const details = { stage, status: response.status, kind, requestId, connection, ...(code ? { code } : {}) }
  return new ChatGptAuthError(`ChatGPT: ${stage} — HTTP ${response.status}. ${hint} Соединение: ${connection}.${code ? ` Код: ${code}.` : ""}${requestId ? ` ID: ${requestId}.` : ""}`, details)
}
