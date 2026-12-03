/**
 * ARCH7 §2.5 (этап 7.5): пресеты и сброс настроек хаба — часть бывшего
 * McpHubManager. Пресет и сброс сначала пишут настройки (config.ts), затем
 * приводят серверы к новому состоянию; значения хаб читает из снимка порта.
 */
import { resetSettings, writePreset } from "./config"
import { resolvePreset } from "./presets"
import { findPresetById } from "./sources/user-presets"
import type { HubCore } from "./hub-core"
import type { DescriptionMode } from "./types"

/**
 * Снимок текущего состояния для «сохранить как пресет» (ТЗ п.1.2a):
 * enabled-флаги + точные списки включённых инструментов (enabledTools →
 * string[]; настроек нет → "all"). SYSTEM пропускается — он не сервер.
 */
export function buildCurrentPresetRules(core: HubCore): {
  servers: Record<string, { enabled: boolean; tools: "all" | string[] }>
  descriptionMode: DescriptionMode
} {
  const s = core.settings()
  const servers: Record<string, { enabled: boolean; tools: "all" | string[] }> = {}
  for (const [name, managed] of core.servers.entries()) {
    const enabled = managed.state.status !== "disabled"
    const settings = s.toolSettings[name]
    if (settings && Array.isArray(settings.enabledTools)) {
      servers[name] = { enabled, tools: [...settings.enabledTools] }
    } else if (settings?.disabledTools && settings.disabledTools.length > 0 && managed.state.tools.length > 0) {
      // disabledTools → инвертируем в точный список по живому набору.
      servers[name] = {
        enabled,
        tools: managed.state.tools.map((t) => t.name).filter((t) => !settings.disabledTools!.includes(t)),
      }
    } else {
      servers[name] = { enabled, tools: "all" }
    }
  }
  return { servers, descriptionMode: s.descriptionMode }
}

/** Applies a named preset: toggles servers, sets tool allowlists, persists everything. */
export async function applyPreset(core: HubCore, presetId: string): Promise<void> {
  // Ищем сначала среди заводских, затем среди пользовательских (ТЗ п.1.2a).
  const found = findPresetById(presetId)
  if (!found) throw new Error(`Пресет "${presetId}" не найден`)
  const preset = found.preset

  const allServerNames = [...core.servers.keys()]
  const liveTools: Record<string, string[]> = {}
  for (const [name, managed] of core.servers.entries()) {
    liveTools[name] = managed.state.tools.map((t) => t.name)
  }

  const { serverEnabled, toolSettings, missingTools, missingServers } = resolvePreset(
    preset,
    liveTools,
    allServerNames,
  )
  // Дрейф пресета не роняет применение — только пометки в журнал (ТЗ п.1.2a).
  for (const [srv, missing] of Object.entries(missingTools)) {
    core.logger.warn(srv, `Пресет «${preset.name}»: инструменты не найдены у сервера — ${missing.join(", ")}`)
  }
  if (missingServers.length > 0) {
    core.logger.warn(null, `Пресет «${preset.name}»: серверов больше нет в конфигурации — ${missingServers.join(", ")}`)
  }
  // Аллоулисты, режим описаний и маркер пресета хаб читает из снимка — после записи.
  writePreset(preset.id, serverEnabled, toolSettings, preset.descriptionMode)
  core.logger.info(null, `Применяется пресет «${preset.name}»`)

  // Toggle servers to match the preset (connect/disconnect as needed)
  await Promise.allSettled(
    Object.entries(serverEnabled).map(async ([name, enabled]) => {
      const managed = core.servers.get(name)
      if (!managed) return
      managed.state.config = { ...managed.state.config, enabled }
      const isDisabled = managed.state.status === "disabled"
      if (enabled && isDisabled) {
        managed.state.status = "disconnected"
        core.health.resetBreaker(managed)
        await core.lifecycle.connectServer(name)
      } else if (!enabled && !isDisabled) {
        if (managed.retryTimer) {
          clearTimeout(managed.retryTimer)
          managed.retryTimer = null
        }
        await core.lifecycle.disconnectClient(managed)
        managed.state.status = "disabled"
        managed.state.tools = []
      }
    }),
  )
  // Пресет меняет аллоулисты, режим описаний и набор серверов разом
  core.directory.refreshSearchIndex()
  core.logger.info(null, `Пресет «${preset.name}» применён`)
}

/**
 * Resets ALL user settings to factory defaults: deletes the persistent
 * overlay (~/.mcp-hub/settings.json), re-reads mcp-servers.json and brings
 * every server to its default state (enable/disable + reconnect so servers
 * that consume {{ALLOWED_DIR...}} placeholders pick up the default dirs).
 */
export async function resetToDefaults(core: HubCore): Promise<void> {
  resetSettings()
  const s = core.settings()
  const config = s.config
  core.lifecycle.applyDerivedState(s)
  core.lastToolCallAt.clear()
  core.directory.resetSchemaCaches()
  // Сброс мог изменить состав внешнего tools/list (delegateExternalEnabled,
  // toolExposureMode, schemaMode) — ревизия обязана пересчитаьься.
  core.directory.invalidateToolsRevision()
  core.logger.info(null, "Настройки сброшены к значениям по умолчанию (mcp-servers.json)")

  await Promise.allSettled(
    [...core.servers.entries()].map(async ([name, managed]) => {
      const serverConfig = config.mcpServers[name]
      if (!serverConfig) return
      managed.state.config = serverConfig
      const shouldEnable = serverConfig.enabled !== false
      const isDisabled = managed.state.status === "disabled"
      core.health.resetBreaker(managed)
      if (shouldEnable) {
        if (isDisabled || managed.state.status === "degraded") managed.state.status = "disconnected"
        // Reconnect even already-connected servers: allowed dirs and env
        // placeholders may have changed back to defaults.
        await core.lifecycle.connectServer(name)
      } else if (!isDisabled) {
        await core.lifecycle.disconnectClient(managed)
        managed.state.status = "disabled"
        managed.state.tools = []
      }
    }),
  )
  core.directory.refreshSearchIndex()
  core.logger.info(null, "Сброс к настройкам по умолчанию завершён")
}
