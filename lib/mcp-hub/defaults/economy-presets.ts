/**
 * ARCH6 §4.4 (строка «свернуть в ContextPolicy.stages и summarizer»), ARCH7 7.6b:
 * пресеты экономии истории Coding Agent. Пользователь выбирает пресет и не
 * более шести тонких ручек (ECONOMY_KNOBS — переопределения таблицы политики);
 * стадии сжатия (правила, LLM-сводка, движок компакции) задаёт пресет.
 * «Своя настройка» (custom) — прежние галочки стадий как есть.
 *
 * Слой defaults: без импортов (читают резолвер профиля, вид настроек для UI и UI).
 *
 * Миграция без потери значений: у сохранённого профиля без поля preset пресет
 * выводится из его стадий (presetOfStages) — совпали со стадиями пресета → этот
 * пресет, иначе custom с прежними значениями. Применение выведенного пресета
 * к тем же стадиям — тождество, поведение не меняется.
 *
 * Найдено при свёртке: галочки deduplicate / collapseErrors / shortenResults и
 * число minGainPercent в рантайме не читаются (ни одного обращения в lib/**) —
 * в пресеты они не входят; сохранённые значения не удаляются (миграция их не
 * трогает), из UI они убраны как не влияющие ни на что.
 */

export type EconomyPresetId = "standard" | "provider" | "summary" | "off" | "custom"

/** Стадии сжатия истории, которые задаёт пресет (ARCH6 §4.2: stages + summarizer). */
export interface EconomyStages {
  /** Механическое сокращение правилами (compactPhysically: stale-замена, повторы). */
  rules: boolean
  /** Структурированная LLM-сводка через пул SUMMARY. */
  summary: boolean
  /** Движок компакции: провайдер (если поддерживает) или локально. */
  compactionEngine: "provider" | "local"
}

export interface EconomyPreset {
  readonly label: string
  readonly description: string
  readonly stages: Readonly<EconomyStages>
}

/**
 * Пресеты. standard — прежние значения по умолчанию (ТЗ(13): local −69,1 %
 * против LLM-сводки, summary выключена).
 */
export const ECONOMY_PRESETS: Readonly<Record<Exclude<EconomyPresetId, "custom">, EconomyPreset>> = Object.freeze({
  standard: Object.freeze({ label: "Стандарт", description: "Сокращение правилами и локальная компакция без запросов к LLM (по умолчанию).", stages: Object.freeze({ rules: true, summary: false, compactionEngine: "local" as const }) }),
  provider: Object.freeze({ label: "Компакция провайдера", description: "Сокращение правилами; компакцию выполняет провайдер, если он её поддерживает.", stages: Object.freeze({ rules: true, summary: false, compactionEngine: "provider" as const }) }),
  summary: Object.freeze({ label: "Правила + сводка", description: "Сокращение правилами и структурированная сводка пулом SUMMARY (расходует его токены).", stages: Object.freeze({ rules: true, summary: true, compactionEngine: "local" as const }) }),
  off: Object.freeze({ label: "Без сокращения истории", description: "История не сокращается правилами и сводкой; остаются обратимые механизмы и жёсткий предел окна.", stages: Object.freeze({ rules: false, summary: false, compactionEngine: "local" as const }) }),
})

export const ECONOMY_PRESET_IDS: readonly EconomyPresetId[] = Object.freeze(["standard", "provider", "summary", "off", "custom"])

/** Тонкие ручки (ARCH6 §4.4: «не более 6»): переопределения таблицы политики. */
export const ECONOMY_KNOBS = Object.freeze(["triggerPercent", "targetPercent", "keepExchanges", "resultTokens", "minSourceTokens"] as const)
export type EconomyKnob = (typeof ECONOMY_KNOBS)[number]

/** Ключи стадий: их правка вручную переводит профиль в custom. */
export const ECONOMY_STAGE_KEYS = Object.freeze(["rules", "summary", "compactionEngine"] as const)

export function isEconomyPresetId(value: unknown): value is EconomyPresetId {
  return typeof value === "string" && (ECONOMY_PRESET_IDS as readonly string[]).includes(value)
}

/** Пресет, стадии которого совпадают с данными, иначе custom. */
export function presetOfStages(stages: EconomyStages): EconomyPresetId {
  for (const id of ["standard", "provider", "summary", "off"] as const) {
    const preset = ECONOMY_PRESETS[id].stages
    if (preset.rules === stages.rules && preset.summary === stages.summary && preset.compactionEngine === stages.compactionEngine) return id
  }
  return "custom"
}
