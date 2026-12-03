/**
 * ARCH6 §4.4 / ARCH7 7.6b: вид настроек экономии для UI и роутов. Роуты
 * получают пресет и переопределения отсюда, а не через resolveTokenEconomy
 * (гард R35-economy-preset: app/** его не вызывает).
 *
 *  - economySettingsView — профиль, выбранный пресет, список пресетов со
 *    стадиями и тонкие ручки (≤ 6, ECONOMY_KNOBS) с диапазонами;
 *  - applyEconomyPatch — проверка и применение правки из UI: сверка ревизии
 *    (вкладки), типы и диапазоны, выбор пресета (стадии берутся из него),
 *    ручная правка стадии (профиль становится custom), порог «цель < запуск».
 *
 * Сохранённые значения не теряются: профиль без пресета получает пресет,
 * выведенный из его стадий (резолвер), прочие поля пишутся как были.
 */
import { ECONOMY_KNOBS, ECONOMY_PRESETS, ECONOMY_PRESET_IDS, ECONOMY_STAGE_KEYS, isEconomyPresetId, type EconomyKnob, type EconomyPresetId, type EconomyStages } from "../../../defaults/economy-presets"
import { ECONOMY_RANGES, resolveTokenEconomy, type StoredTokenEconomy, type TokenEconomySettings } from "../../token-economy-settings"

export interface EconomyPresetView {
  readonly id: EconomyPresetId
  readonly label: string
  readonly description: string
  /** Стадии пресета; у custom — текущие стадии профиля. */
  readonly stages: EconomyStages
}

export interface EconomyKnobView {
  readonly key: EconomyKnob
  readonly value: number
  readonly range: readonly [number, number]
}

export interface EconomySettingsView {
  readonly profile: TokenEconomySettings
  readonly preset: EconomyPresetId
  readonly presets: readonly EconomyPresetView[]
  readonly knobs: readonly EconomyKnobView[]
}

/** Ошибка правки: status — HTTP-код ответа роута (409 — профиль изменён в другой вкладке). */
export class EconomyPatchError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) {
    super(message)
  }
}

const stagesOf = (profile: TokenEconomySettings): EconomyStages => ({
  rules: profile.rules,
  summary: profile.summary,
  compactionEngine: profile.compactionEngine === "provider" ? "provider" : "local",
})

/** Профиль экономии из сохранённых настроек (с миграцией и пресетом). */
export function economyProfileOf(stored?: StoredTokenEconomy): TokenEconomySettings {
  return resolveTokenEconomy(stored)
}

export function economySettingsView(stored?: StoredTokenEconomy): EconomySettingsView {
  const profile = resolveTokenEconomy(stored)
  const presets = ECONOMY_PRESET_IDS.map((id): EconomyPresetView => id === "custom"
    ? { id, label: "Своя настройка", description: "Стадии сжатия заданы вручную.", stages: stagesOf(profile) }
    : { id, label: ECONOMY_PRESETS[id].label, description: ECONOMY_PRESETS[id].description, stages: { ...ECONOMY_PRESETS[id].stages } })
  const knobs = ECONOMY_KNOBS.map((key): EconomyKnobView => ({ key, value: profile[key], range: ECONOMY_RANGES[key] ?? [0, Infinity] }))
  return { profile, preset: profile.preset, presets, knobs }
}

/**
 * Правка из UI → новый профиль (ревизия +1). Бросает EconomyPatchError.
 * `body` — { revision, patch } как у PATCH /api/agent/token-economy.
 */
export function applyEconomyPatch(stored: StoredTokenEconomy | undefined, body: unknown): TokenEconomySettings {
  const current = resolveTokenEconomy(stored)
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new EconomyPatchError("Ожидается объект { revision, patch }")
  const request = body as { revision?: unknown; patch?: unknown }
  if (request.revision !== current.revision) throw new EconomyPatchError("Настройки изменились в другой вкладке. Обновите страницу.", 409)
  const patch = request.patch
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new EconomyPatchError("Ожидается объект настроек")
  const entries = Object.entries(patch as Record<string, unknown>)
  for (const [key, value] of entries) {
    if (key === "revision" || !(key in current)) throw new EconomyPatchError(`Неизвестная настройка: ${key}`)
    if (key === "preset") {
      if (!isEconomyPresetId(value)) throw new EconomyPatchError(`Неизвестный пресет: ${String(value)} (допустимы ${ECONOMY_PRESET_IDS.join(", ")})`)
      continue
    }
    const sample = current[key as keyof TokenEconomySettings]
    if (typeof value !== typeof sample) throw new EconomyPatchError(`Неверный тип: ${key}`)
    const range = ECONOMY_RANGES[key]
    if (range && (!Number.isInteger(value) || Number(value) < range[0] || Number(value) > range[1])) throw new EconomyPatchError(`Значение ${key} должно быть ${range[0]}–${range[1]}`)
  }
  const patchObject = patch as Partial<TokenEconomySettings>
  const touchesStages = ECONOMY_STAGE_KEYS.some(key => key in patchObject)
  if (patchObject.preset !== undefined && patchObject.preset !== "custom" && touchesStages) throw new EconomyPatchError("Выберите пресет или задайте стадии вручную (пресет «Своя настройка»), но не то и другое в одной правке")
  const merged: StoredTokenEconomy = { ...current, ...patchObject, revision: current.revision + 1 }
  // Ручная правка стадии — «своя настройка»; выбор пресета — стадии из пресета (резолвер).
  if (touchesStages) merged.preset = "custom"
  if (merged.thresholdMode === "manual" && (merged.targetPercent ?? 0) >= (merged.triggerPercent ?? 0)) throw new EconomyPatchError("Цель должна быть меньше порога запуска")
  if (!["auto", "manual"].includes(merged.thresholdMode ?? "")) throw new EconomyPatchError("Неверный режим порога")
  // P2-01: «Авто» не выбирается — два однозначных значения; легаси 'auto' мигрирует в 'provider'.
  if (merged.compactionEngine === "auto") merged.compactionEngine = "provider"
  if (!["provider", "local"].includes(merged.compactionEngine ?? "")) throw new EconomyPatchError("Неверный движок сжатия (provider | local)")
  return resolveTokenEconomy(merged)
}
