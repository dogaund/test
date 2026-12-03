/**
 * ARCH6 §4.2: политика ВНЕ хода (предпросмотр запроса, оценка контекста,
 * сводка вручную): тот же buildPolicy, что INIT хода, из свежего снимка
 * настроек. Внутри хода — только TurnConfig.policy.
 */
import { buildPolicy, type TurnPolicy } from "./build"
import { modeOf, type ModeSelection, type StoredModeFlags } from "./mode"
import { readSettingsSnapshot, type SettingsSnapshot } from "./settings-snapshot"

export function livePolicy(chat: StoredModeFlags | null | undefined, override: Partial<ModeSelection> = {}, snapshot: SettingsSnapshot = readSettingsSnapshot()): TurnPolicy {
  return buildPolicy(modeOf(chat, override), snapshot)
}
