/**
 * §автозаполнение (Д72): выделенный limits-API провайдера — САМЫЙ ТОЧНЫЙ уровень
 * каскада обнаружения лимитов (API → заголовки → ручной).
 *
 * Не все провайдеры имеют такой эндпоинт: у Groq/Mistral его нет вовсе (лимиты
 * приходят только в заголовках ответа), поэтому дискаверер провайдер-специфичен и
 * ОПЦИОНАЛЕН. Если у провайдера реализации нет или нужный ключ не задан — тихо
 * возвращаем пусто, и вызывающий падает на заголовочный уровень каскада.
 *
 * Ключевое отличие от заголовков: limits-API отдаёт лимиты БЕЗ траты квоты и до
 * первого реального запроса, поэтому карточка провайдера может показать rpm/tpm
 * сразу после добавления ключа.
 */
import type { LLMProvider, ProviderKey, QuotaDimension } from "./types"
import { llmApiFetch } from "./llm-api-proxy"

/** Значение лимита из выделенного API (в отличие от HeaderLimit — без remaining/reset). */
export interface DiscoveredLimits {
  /** Провайдерский срез (общий на аккаунт/организацию), если API его отдаёт. */
  provider?: Partial<Record<QuotaDimension, number>>
  /** Пер-модельные лимиты по id модели. */
  perModel?: Record<string, Partial<Record<QuotaDimension, number>>>
}

/** Секрет ключа: сырой `apiKey` или значение env-переменной. Никогда не логируется. */
function keySecret(key: ProviderKey): string | null {
  if (key.apiKey && key.apiKey.trim()) return key.apiKey.trim()
  if (!key.apiKeyEnv) return null
  const v = process.env[key.apiKeyEnv]
  return typeof v === "string" && v.trim() ? v.trim() : null
}

/**
 * OpenAI Rate Limits API:
 *   GET {baseUrl}/organization/projects/{projectId}/rate_limits
 * отдаёт per-model `max_requests_per_1_minute` (rpm), `max_tokens_per_1_minute`
 * (tpm), `max_requests_per_1_day` (rpd). Требует ORG ADMIN-ключ и project_id —
 * оба отдельны от инференс-ключа, поэтому шаг опционален: без них тихо пропускаем.
 *
 * Admin-ключ и project_id берём из полей ключа `adminApiKeyEnv`/`projectId`, если
 * оператор их задал; иначе дискавери недоступно (это ОЖИДАЕМО, не ошибка).
 */
async function fetchOpenAiLimits(
  provider: LLMProvider,
  key: ProviderKey,
  signal?: AbortSignal,
): Promise<DiscoveredLimits | null> {
  const adminKey =
    (key.adminApiKeyEnv && process.env[key.adminApiKeyEnv]?.trim()) || undefined
  const projectId = key.projectId?.trim()
  // Нет admin-ключа или проекта — limits-API недоступно; падаем на заголовки.
  if (!adminKey || !projectId) return null

  const base = provider.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")
  const url = `${base}/v1/organization/projects/${encodeURIComponent(projectId)}/rate_limits?limit=100`
  const res = await llmApiFetch(url, {
    headers: { authorization: `Bearer ${adminKey}` },
    signal,
  }, provider.useProxy !== false)
  if (!res.ok) return null

  const body = (await res.json()) as {
    data?: Array<{
      model?: string
      max_requests_per_1_minute?: number
      max_tokens_per_1_minute?: number
      max_requests_per_1_day?: number
    }>
  }
  if (!Array.isArray(body.data)) return null

  const perModel: Record<string, Partial<Record<QuotaDimension, number>>> = {}
  for (const row of body.data) {
    if (!row.model) continue
    const dims: Partial<Record<QuotaDimension, number>> = {}
    if (typeof row.max_requests_per_1_minute === "number") dims.rpm = row.max_requests_per_1_minute
    if (typeof row.max_tokens_per_1_minute === "number") dims.tpm = row.max_tokens_per_1_minute
    if (typeof row.max_requests_per_1_day === "number") dims.rpd = row.max_requests_per_1_day
    if (Object.keys(dims).length > 0) perModel[row.model] = dims
  }
  return Object.keys(perModel).length > 0 ? { perModel } : null
}

/** Реестр провайдер-специфичных дискавереров limits-API. */
const DISCOVERERS: Record<
  string,
  (p: LLMProvider, k: ProviderKey, signal?: AbortSignal) => Promise<DiscoveredLimits | null>
> = {
  openai: fetchOpenAiLimits,
}

/**
 * Верхний уровень каскада: пытается получить объявленные лимиты из выделенного
 * limits-API провайдера. Возвращает `null`, если у провайдера нет дискаверера,
 * нет нужного ключа, или API недоступно — во всех случаях вызывающий переходит к
 * заголовочному уровню. Никогда не бросает: сбой сети/API — это «нет данных».
 */
export async function fetchDeclaredLimits(
  provider: LLMProvider,
  key: ProviderKey,
  signal?: AbortSignal,
): Promise<DiscoveredLimits | null> {
  const discoverer = DISCOVERERS[provider.protocol] ?? DISCOVERERS[provider.id]
  if (!discoverer) return null
  if (!keySecret(key)) return null
  try {
    return await discoverer(provider, key, signal)
  } catch {
    return null
  }
}
