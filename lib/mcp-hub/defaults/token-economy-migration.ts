/**
 * ARCH7 7.1 (§3.1): миграция сохранённого профиля экономии токенов — без
 * импортов (слой defaults: вызывается и config.ts при чтении settings.json,
 * и резолвером agent/token-economy-settings.ts).
 *
 * Удалены поля абляции ТЗ(12) этапа F (smallArrivalCaps, existingEconomy,
 * economyThreshold — по умолчанию true, «выключение» было только для бенча)
 * и мёртвые поля сводки (costMode, summaryOutputTokens, maxInputTokens,
 * maxOutputTokens — @deprecated, ничего не ограничивали). Поведение
 * сохраняется: единственное поле с эффектом — costMode=true без
 * thresholdMode — переходит в thresholdMode='manual' (так его и читал
 * резолвер ревизии 4).
 */

const REMOVED_TOKEN_ECONOMY_FIELDS = ["costMode", "summaryOutputTokens", "maxInputTokens", "maxOutputTokens", "smallArrivalCaps", "existingEconomy", "economyThreshold"] as const
export type RemovedTokenEconomyField = (typeof REMOVED_TOKEN_ECONOMY_FIELDS)[number]

/** Профиль без удалённых полей; null — мигрировать нечего (профиль уже чистый или не объект). */
export function migrateStoredTokenEconomy<T extends object>(raw: T | null | undefined): Omit<T, RemovedTokenEconomyField> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const stored = raw as Record<string, unknown>
  if (!REMOVED_TOKEN_ECONOMY_FIELDS.some(key => key in stored)) return null
  const next: Record<string, unknown> = { ...stored }
  if (next.thresholdMode === undefined && next.costMode === true) next.thresholdMode = "manual"
  for (const key of REMOVED_TOKEN_ECONOMY_FIELDS) delete next[key]
  return next as Omit<T, RemovedTokenEconomyField>
}
