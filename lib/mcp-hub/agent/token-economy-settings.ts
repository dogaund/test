import { migrateStoredTokenEconomy, type RemovedTokenEconomyField } from '../defaults/token-economy-migration'
import { ECONOMY_PRESETS, isEconomyPresetId, presetOfStages, type EconomyPresetId } from '../defaults/economy-presets'
/**
 * Shared, serializable profile. Optional fields migrate old installations safely.
 *
 * ARCH7 7.1 (§3.1): удалены поля абляции ТЗ(12) этапа F (smallArrivalCaps,
 * existingEconomy, economyThreshold — по умолчанию true, «выключение» было
 * только для бенча) и мёртвые поля сводки (costMode, summaryOutputTokens,
 * maxInputTokens, maxOutputTokens — помечены @deprecated, ничего не
 * ограничивали). Сохранённые профили мигрируют при чтении settings.json
 * (defaults/token-economy-migration.ts): поля исчезают из файла, а
 * costMode=true (ручной порог старых установок) переходит в
 * thresholdMode='manual'. revision — счётчик правок профиля (PATCH сверяет
 * его с вкладкой), а не версия формата.
 *
 * ARCH6 §4.4 / ARCH7 7.6b: стадии сжатия (rules, summary, compactionEngine)
 * задаёт пресет (defaults/economy-presets.ts); custom — свои значения стадий.
 * Профиль без preset (все установки до 7.6b) получает пресет, выведенный из его
 * стадий, — значения не теряются, поведение не меняется. UI и роуты работают
 * через agent/core/policy/settings-view.ts.
 */

export interface TokenEconomySettings {
  revision: number
  /** Пресет стадий сжатия (7.6b); custom — rules/summary/compactionEngine как заданы. */
  preset: EconomyPresetId
  thresholdMode?: 'auto' | 'manual'
  /** Серверное сжатие внутри текущего хода (длинный цикл инструментов). Выключено, пока нет фикстуры T18 на реальном API. */
  inTurnServerCompaction?: boolean
  compactionEngine?: 'auto' | 'provider' | 'local'
  rules: boolean
  summary: boolean
  defaultEnabled: boolean
  /** @deprecated 7.6b: в рантайме не читается (ни одного обращения в lib/**); значение хранится как было. */
  deduplicate: boolean
  /** @deprecated 7.6b: в рантайме не читается; значение хранится как было. */
  collapseErrors: boolean
  /** @deprecated 7.6b: в рантайме не читается; значение хранится как было. */
  shortenResults: boolean
  keepExchanges: number
  resultTokens: number
  artifactQuotaMb?: number
  /** @deprecated 7.6b: в рантайме не читается; значение хранится как было. */
  minGainPercent: number
  triggerPercent: number
  targetPercent: number
  minSourceTokens: number
  maxRequests: number
  timeoutSeconds: number
  cache: boolean
}

/** Сырой сохранённый профиль: текущие поля + удалённые (читаются только миграцией). */
export type StoredTokenEconomy = Partial<TokenEconomySettings> & Partial<Record<RemovedTokenEconomyField, unknown>>

const DEFAULT_TOKEN_ECONOMY: TokenEconomySettings = {
  // Правка 3 ревью tz13-c3 задала здесь же defaultEnabled=true «решением
  // владельца». Ревью tz13-c4 (P0-3) вернула false: замеры этого не
  // подтверждают — цикл 2: «Q и E равны, экономию по умолчанию не предлагать
  // (выгоды 15% нет)»; матрица цикла 4: медиана входа у E на 5% ХУЖЕ, на
  // long-1 E-lazy тратит 120 187 против 59 176 у Q; ТЗ(11), раздел «Не
  // делать»: «включение экономии по умолчанию». Остальные дефолты — по
  // замерам ТЗ(13) и остаются:
  //  - compactionEngine 'local' (phase-1, H9): −69,1 % входных токенов без
  //    потери фактов (против 'auto' с LLM-сводкой) — когда экономия ВКЛЮЧЕНА;
  //  - summary false: без LLM-сводки (механическое сжатие + recall-архив).
  //  Режим экономии включается явно: галочкой в чате или chat.tokenEconomy.
  revision: 4, preset: 'standard', thresholdMode: 'auto', inTurnServerCompaction: false, compactionEngine: 'local', rules: true, summary: false, defaultEnabled: false,
  deduplicate: true, collapseErrors: false, shortenResults: false,
  keepExchanges: 0, resultTokens: 0, artifactQuotaMb: 500, minGainPercent: 0,
  triggerPercent: 100, targetPercent: 100, minSourceTokens: 0,
  maxRequests: Infinity, timeoutSeconds: 60, cache: true,
}
export const ECONOMY_RANGES: Record<string, readonly [number, number]> = {
  keepExchanges: [0,Infinity], resultTokens: [0,Infinity], artifactQuotaMb: [1,10240], minGainPercent: [0,100],
  triggerPercent: [0,100], targetPercent: [0,100], minSourceTokens: [0,Infinity],
  maxRequests: [1,10], timeoutSeconds: [10,180],
}

export function resolveTokenEconomy(input?: StoredTokenEconomy): TokenEconomySettings {
  let raw: StoredTokenEconomy | undefined = input
  // Миграция на ревизию 4 (правка 3 ревью tz13-c3): в профилях ревизии ≤ 3
  // три поля могли быть записаны СТАРЫМИ дефолтами (auto/true/false) — их
  // заменяем новыми значениями по умолчанию. Явно выбранные пользователем
  // значения (provider/local, false/true) сохраняются как есть.
  // ТЗ-АРХ-4-АУДИТ (P2-01): 'auto' больше НЕ молча превращается в 'local'.
  // Раньше ревизия ≥4 с ЯВНЫМ 'auto' резолвилась в 'local' — молча терялось
  // выбранное пользователем значение, хотя фактически 'auto' всегда работала
  // как 'provider' (context-policy: всё, что не 'local' → provider при
  // поддержке). Теперь 'auto' мигрирует в 'provider' с сохранением фактического
  // поведения; пункт «Авто» убран из UI и валидации — остаются ДВА однозначных
  // значения: provider (предпочитать провайдера при поддержке) и local.
  if (raw && typeof raw === 'object' && !(raw.revision !== undefined && Number.isSafeInteger(raw.revision) && raw.revision >= 4)) {
    const migrated: StoredTokenEconomy = { ...raw }
    if (migrated.compactionEngine === undefined || migrated.compactionEngine === 'auto') { if (migrated.compactionEngine === 'auto') migrated.compactionEngine = 'provider'; else delete migrated.compactionEngine }
    if (migrated.summary === undefined || migrated.summary === true) delete migrated.summary
    if (migrated.defaultEnabled === undefined || migrated.defaultEnabled === false) delete migrated.defaultEnabled
    raw = migrated
  }
  // ARCH7 7.1: та же миграция, что config.ts применяет к settings.json.
  if (raw) raw = migrateStoredTokenEconomy(raw) ?? raw
  const result = {...DEFAULT_TOKEN_ECONOMY}
  if (!raw || typeof raw !== 'object') return result
  for (const key of Object.keys(result) as Array<keyof TokenEconomySettings>) {
    const value = raw[key]
    if (typeof result[key] === 'boolean' && typeof value === 'boolean') Object.assign(result, {[key]:value})
    const range = ECONOMY_RANGES[key]
    if (range && typeof value === 'number' && Number.isFinite(value)) Object.assign(result, {[key]:Math.max(range[0],Math.min(range[1],Math.floor(value)))})
  }
  result.revision = Math.max(4, Number.isSafeInteger(raw.revision) && raw.revision! > 0 ? raw.revision! : 4)
  result.thresholdMode = raw.thresholdMode === 'manual' ? 'manual' : 'auto'
  // Явный выбор провайдера/локального движка уважается; иначе остаётся дефолт
  // из DEFAULT_TOKEN_ECONOMY ('local' с ревизии 4) — а не жёсткий 'auto'.
  // P2-01: 'auto' (легаси-значение) резолвится в 'provider' — ровно так он
  // всегда и работал на исполнении; молчаливая подмена на 'local' запрещена.
  if (raw.compactionEngine === 'provider' || raw.compactionEngine === 'local' || raw.compactionEngine === 'auto') result.compactionEngine = raw.compactionEngine === 'auto' ? 'provider' : raw.compactionEngine
  result.targetPercent = Math.min(result.targetPercent, result.triggerPercent)
  // ARCH6 §4.4 / 7.6b: пресет задаёт стадии; без сохранённого пресета он выводится
  // из стадий (миграция без потери значений), custom оставляет стадии как есть.
  if (isEconomyPresetId(raw.preset) && raw.preset !== 'custom') Object.assign(result, ECONOMY_PRESETS[raw.preset].stages)
  result.preset = presetOfStages({ rules: result.rules, summary: result.summary, compactionEngine: result.compactionEngine === 'provider' ? 'provider' : 'local' })
  return result
}
