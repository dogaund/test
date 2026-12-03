/**
 * ARCH7 §2.3 (этап 7.4): токены внешних клиентов /api/mcp с профилями доступа.
 *
 * Вместо одного общего Bearer — список токенов. Каждый токен несёт профиль
 * (trusted / guarded / read-only), флаг экономии, зависящей от контекста
 * клиента, и ограничения по проектам и серверам.
 *
 * Миграция (§2.3): прежний единственный токен (`auth.token` без списка)
 * становится записью `legacy` с профилем `trusted` — поведение уже
 * подключённых клиентов не меняется. Слот основного токена (переключатель
 * «Требовать Bearer-токен» и его перегенерация) остаётся этой записью.
 * Новые токены из списка создаются с профилем `guarded`.
 *
 * Модуль — чистые функции без состояния: его импортирует config.ts (слой ниже
 * agent/delegate/code-index), поэтому здесь только node:crypto и типы.
 */
import crypto from "node:crypto"
import type { AuthConfig, ExternalAccessProfile, ExternalTokenConfig } from "../types"

/** Идентификатор записи, в которую мигрирует прежний единственный токен. */
export const LEGACY_TOKEN_ID = "legacy"

const PROFILES: readonly ExternalAccessProfile[] = ["trusted", "guarded", "read-only"]

export function isExternalAccessProfile(value: unknown): value is ExternalAccessProfile {
  return typeof value === "string" && (PROFILES as readonly string[]).includes(value)
}

const cleanList = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const items = [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map(item => item.trim()))]
  return items.length ? items : undefined
}

function parseToken(raw: unknown): ExternalTokenConfig | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== "string" || !r.id || typeof r.token !== "string" || !r.token) return null
  const projects = cleanList(r.projects)
  const servers = cleanList(r.servers)
  return {
    id: r.id,
    label: typeof r.label === "string" && r.label.trim() ? r.label.trim() : r.id,
    token: r.token,
    // Запись без профиля — только из ранних черновиков формата: безопаснее guarded.
    profile: isExternalAccessProfile(r.profile) ? r.profile : "guarded",
    ...(r.economy === true ? { economy: true } : {}),
    ...(projects ? { projects } : {}),
    ...(servers ? { servers } : {}),
    ...(typeof r.createdAt === "number" ? { createdAt: r.createdAt } : {}),
  }
}

/**
 * Нормализует секцию auth и выполняет миграцию: прежний токен без списка →
 * запись `legacy` с профилем trusted. `token` всегда равен секрету основной
 * записи (legacy), если она есть, — его читают прежние клиенты UI и api-guard.
 */
export function migrateAuthConfig(raw: Partial<AuthConfig> | null | undefined): AuthConfig {
  const enabled = raw?.enabled === true
  const legacyToken = typeof raw?.token === "string" && raw.token ? raw.token : null
  const parsed = Array.isArray(raw?.tokens) ? raw.tokens.map(parseToken).filter((t): t is ExternalTokenConfig => t !== null) : []
  const seen = new Set<string>()
  const tokens = parsed.filter(t => (seen.has(t.id) ? false : (seen.add(t.id), true)))
  if (legacyToken && !tokens.some(t => t.id === LEGACY_TOKEN_ID)) {
    tokens.unshift({ id: LEGACY_TOKEN_ID, label: "Основной токен", token: legacyToken, profile: "trusted" })
  }
  const primary = tokens.find(t => t.id === LEGACY_TOKEN_ID)?.token ?? null
  return { enabled, token: primary, ...(tokens.length ? { tokens } : {}) }
}

/** Основной токен: создать (trusted, слот прежнего токена) или перегенерировать секрет. */
export function withPrimaryToken(auth: AuthConfig, regenerate: boolean): AuthConfig {
  const tokens = [...(auth.tokens ?? [])]
  const index = tokens.findIndex(t => t.id === LEGACY_TOKEN_ID)
  if (index === -1) {
    tokens.unshift({ id: LEGACY_TOKEN_ID, label: "Основной токен", token: newSecret(), profile: "trusted", createdAt: Date.now() })
  } else if (regenerate) {
    tokens[index] = { ...tokens[index]!, token: newSecret() }
  }
  return migrateAuthConfig({ ...auth, tokens, token: null })
}

export function newSecret(): string {
  return crypto.randomBytes(24).toString("hex")
}

export interface ExternalTokenInput {
  label?: string
  profile?: ExternalAccessProfile
  economy?: boolean
  projects?: string[]
  servers?: string[]
}

/** Проверка входа API токенов; null — вход корректен. */
export function validateExternalTokenInput(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "ожидается объект токена"
  const r = input as Record<string, unknown>
  if (r.label !== undefined && (typeof r.label !== "string" || r.label.length > 80)) return "label — строка до 80 символов"
  if (r.profile !== undefined && !isExternalAccessProfile(r.profile)) return `profile — одно из: ${PROFILES.join(", ")}`
  if (r.economy !== undefined && typeof r.economy !== "boolean") return "economy — true или false"
  for (const key of ["projects", "servers"] as const) {
    const list = r[key]
    if (list !== undefined && (!Array.isArray(list) || !list.every(item => typeof item === "string"))) return `${key} — массив строк`
  }
  return null
}

/** Новый токен списка: по умолчанию профиль guarded (§2.3), экономия выключена. */
export function createExternalToken(input: ExternalTokenInput = {}): ExternalTokenConfig {
  const id = `tok_${crypto.randomBytes(6).toString("hex")}`
  const projects = cleanList(input.projects)
  const servers = cleanList(input.servers)
  return {
    id,
    label: input.label?.trim() || "Внешний клиент",
    token: newSecret(),
    profile: input.profile ?? "guarded",
    ...(input.economy === true ? { economy: true } : {}),
    ...(projects ? { projects } : {}),
    ...(servers ? { servers } : {}),
    createdAt: Date.now(),
  }
}

/** Изменение полей токена (секрет и id не меняются). */
export function updateExternalToken(token: ExternalTokenConfig, patch: ExternalTokenInput): ExternalTokenConfig {
  const next: ExternalTokenConfig = { ...token }
  if (patch.label !== undefined) next.label = patch.label.trim() || token.label
  if (patch.profile !== undefined) next.profile = patch.profile
  if (patch.economy !== undefined) { if (patch.economy) next.economy = true; else delete next.economy }
  for (const key of ["projects", "servers"] as const) {
    if (patch[key] === undefined) continue
    const list = cleanList(patch[key])
    if (list) next[key] = list
    else delete next[key]
  }
  return next
}

/** Сравнение без утечки по времени (разная длина — фиксированная стоимость). */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8")
  const bufB = Buffer.from(b, "utf8")
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA)
    return false
  }
  return crypto.timingSafeEqual(bufA, bufB)
}

/**
 * Токен по заголовку Authorization. Сравнение — со всеми записями без раннего
 * выхода (время ответа не выдаёт позицию токена в списке).
 */
export function findTokenByBearer(auth: AuthConfig, header: string | null | undefined): ExternalTokenConfig | null {
  if (!header) return null
  let found: ExternalTokenConfig | null = null
  for (const token of auth.tokens ?? []) {
    if (safeEqual(header, `Bearer ${token.token}`) && !found) found = token
  }
  return found
}

/** Экономия, зависящая от контекста клиента: у trusted всегда выключена (§2.3). */
export function tokenContextEconomy(token: Pick<ExternalTokenConfig, "profile" | "economy">): boolean {
  return token.profile !== "trusted" && token.economy === true
}

/**
 * Неявный токен при выключенной авторизации: эндпоинт открыт только локально
 * (loopback, см. api-guard.ts), клиенты — те же, что до этапа. Профиль trusted.
 */
export const ANONYMOUS_LOCAL_TOKEN: Readonly<ExternalTokenConfig> = Object.freeze({ id: "local", label: "Без авторизации (локально)", token: "", profile: "trusted" })
