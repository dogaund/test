/**
 * ARCH7 §2.5: порт настроек хаба и снимок, который хаб читает на каждый вызов.
 *
 * Этап 7.0 завёл порт (readConfig / readSettings / experimentEnabled поверх
 * config.ts). Этап 7.5 (разделение хаба) удаляет сеттеры-зеркала: у частей хаба
 * (server-lifecycle, server-health, tool-directory, hub-*) нет полей,
 * дублирующих настройки. Каждая операция берёт `HubSettingsSnapshot` у порта
 * (`snapshot()`) и читает значения из него; производные кэши (классификатор,
 * настройки каскада поиска, опции скриншотов, компактные схемы, ревизия
 * tools/list) ключуются значениями снимка, а не живут отдельно от него.
 *
 * Перечитывание — по mtime файлов: кэш readConfig()/readSettings() в config.ts
 * ключуется (путь, mtimeMs, size), поэтому повторный снимок без изменений
 * файлов не парсит JSON. Глобальных полей порт не держит.
 *
 * Прямых readConfig()/readSettings()/experimentEnabled() здесь нет: порт стоит
 * над единственным читателем настроек (agent/core/policy/settings-snapshot.ts,
 * гард R33-hub-split).
 */
import type { ExperimentName } from "./defaults/experiments"
import { DEFAULT_AGENT_MAX_ITERATIONS } from "./defaults/agent-limits"
import {
  DEFAULT_LIST_MAX_ROWS,
  DEFAULT_MAX_RESULT_CHARS,
  DEFAULT_SCREENSHOT_JPEG_QUALITY,
  DEFAULT_SCREENSHOT_MAX_WIDTH,
  resolveCodeIndexSettings,
  resolveMemoryGuardSettings,
  resolveSearchSettings,
} from "./config"
import { readExperiment, readHubConfig, readHubUserSettings } from "./agent/core/policy/settings-snapshot"
import type {
  AuthConfig,
  CodeIndexSettings,
  DescriptionMode,
  HubConfig,
  MemoryGuardSettings,
  ObservationToolPatterns,
  SchemaMode,
  SearchSettings,
  ToolExposureMode,
  ToolSettings,
  UserSettings,
} from "./types"

/**
 * Настройки хаба на момент вызова. Значения нормализованы теми же правилами,
 * по которым до этапа 7.5 заполнялись зеркала (registerServers / reloadConfig).
 */
export interface HubSettingsSnapshot {
  /** Действующая конфигурация целиком (серверы, codeIndex, …). */
  readonly config: HubConfig
  readonly allowedDirectories: string[]
  readonly dirsEnforced: boolean
  readonly allowedOrigins: string[]
  readonly originsEnforced: boolean
  /** Консоль: включена только явной true (закрыта и при сбое чтения конфига). */
  readonly bashEnabled: boolean
  readonly auth: AuthConfig
  readonly toolSettings: Record<string, ToolSettings>
  readonly descriptionMode: DescriptionMode
  readonly schemaMode: SchemaMode
  readonly toolExposureMode: ToolExposureMode
  readonly serverAliases: boolean
  readonly activePreset: string | null
  readonly lazyStart: boolean
  /** Idle-shutdown ленивых серверов, мс (null — выключено). */
  readonly idleShutdownMs: number | null
  readonly delegateExternalEnabled: boolean
  readonly screenshotDiff: boolean
  readonly screenshotMaxWidth: number | null
  readonly screenshotJpegQuality: number
  readonly observationTools: ObservationToolPatterns | undefined
  readonly search: SearchSettings
  readonly memoryGuard: MemoryGuardSettings
  readonly codeIndex: CodeIndexSettings
  readonly maxResultChars: number | null
  readonly cleanResults: boolean
  readonly listMaxRows: number | null
  readonly agentMaxIterations: number
  readonly logSinceAuto: boolean
  readonly toolListShortenUnchanged: boolean
  readonly noiseFilter: boolean
  readonly dedupResults: boolean
  /** Слой settings.json как есть (logging → RingLogger.configure). */
  readonly logging: UserSettings["logging"]
  readonly benchAutoResume: boolean
}

export interface SettingsPort {
  /** Свежий снимок настроек хаба (перечитывание по mtime в config.ts). */
  snapshot(): HubSettingsSnapshot
  /** Методика ТЗ(13): env + галочки UI. */
  experimentEnabled(name: ExperimentName): boolean
}

/** Минуты idle-shutdown из конфига → мс (null = выключено). */
function idleMs(minutes: number | null | undefined): number | null {
  return typeof minutes === "number" && minutes >= 1 ? Math.floor(minutes) * 60_000 : null
}

/** Снимок из уже прочитанных конфигурации и слоя настроек пользователя. */
export function hubSettingsOf(config: HubConfig, settings: UserSettings): HubSettingsSnapshot {
  return Object.freeze({
    config,
    allowedDirectories: config.allowedDirectories,
    dirsEnforced: config.dirsEnforced !== false,
    allowedOrigins: config.allowedOrigins ?? [],
    originsEnforced: config.originsEnforced !== false,
    bashEnabled: config.bashEnabled === true,
    auth: config.auth ?? { enabled: false, token: null },
    toolSettings: config.toolSettings ?? {},
    descriptionMode: config.descriptionMode ?? "compact",
    schemaMode: config.schemaMode ?? "compact",
    toolExposureMode: config.toolExposureMode ?? "all",
    serverAliases: config.serverAliases !== false,
    activePreset: config.activePreset ?? null,
    lazyStart: config.lazyStart === true,
    idleShutdownMs: idleMs(config.idleShutdownMinutes),
    delegateExternalEnabled: config.delegateExternalEnabled !== false,
    screenshotDiff: config.screenshotDiff !== false,
    screenshotMaxWidth: config.screenshotMaxWidth === undefined ? DEFAULT_SCREENSHOT_MAX_WIDTH : config.screenshotMaxWidth,
    screenshotJpegQuality: config.screenshotJpegQuality ?? DEFAULT_SCREENSHOT_JPEG_QUALITY,
    observationTools: config.observationTools,
    search: resolveSearchSettings(config.search),
    memoryGuard: resolveMemoryGuardSettings(config.memoryGuard),
    codeIndex: resolveCodeIndexSettings(config.codeIndex),
    maxResultChars: config.maxResultChars === undefined ? DEFAULT_MAX_RESULT_CHARS : config.maxResultChars,
    cleanResults: config.cleanResults !== false,
    listMaxRows: config.listMaxRows === undefined ? DEFAULT_LIST_MAX_ROWS : config.listMaxRows,
    agentMaxIterations: config.agentMaxIterations ?? DEFAULT_AGENT_MAX_ITERATIONS,
    logSinceAuto: config.logSinceAuto !== false,
    toolListShortenUnchanged: config.toolListShortenUnchanged !== false,
    noiseFilter: config.noiseFilter !== false,
    dedupResults: config.dedupResults !== false,
    logging: settings.logging,
    // ТЗ бенча §10 шаг 5: галочка автодоиспытания читается из settings.json; по
    // умолчанию ВКЛЮЧЕНА (выключенная оставляла отложенные квотой пары навсегда).
    benchAutoResume: settings.benchAutoResume !== false,
  })
}

/** Порт по умолчанию: файлы hub-home через единственный читатель настроек (кэш по mtime). */
export const fileSettingsPort: SettingsPort = {
  snapshot: () => hubSettingsOf(readHubConfig(), readHubUserSettings()),
  experimentEnabled: name => readExperiment(name),
}
