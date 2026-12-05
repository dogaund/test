/**
 * ARCH6 §4.5: ЕДИНСТВЕННОЕ чтение настроек, конфигурации хаба и методик
 * в agent/** и delegate/worker* (гард R8+). ARCH7 §2.5 (этап 7.5): и во всём
 * lib/** и app/** — хаб читает настройки через SettingsPort поверх этого модуля
 * (гард R33-hub-split: 0 прямых readSettings/readConfig/experimentEnabled вне
 * этого файла и мест их определения).
 *
 * Ядро хода (core/**, кроме core/policy) настроек не читает вовсе: снимок
 * строится один раз на ход (агент — INIT, воркер — создание сессии) и
 * приходит вниз в TurnConfig. Внеходовые контуры (предпросмотр запроса,
 * создание чата, синхронизация каталогов) читают свежий снимок здесь же.
 *
 * Сбой чтения настроек → документированные дефолты (как прежде
 * resolveSharedRuntime): ход не должен падать из-за битого settings.json.
 */
import { hubBuiltinDefaults, readConfig, readSettings, resolveCodeIndexSettings } from "../../../config"
import type { HubConfig, UserSettings } from "../../../types"
import { EXPERIMENT_NAMES, type ExperimentName } from "../../../defaults/experiments"
import { experimentEnabled, runWithTurnExperiments } from "../../experiments"
import { resolveTokenEconomy, type TokenEconomySettings } from "../../token-economy-settings"

/** Методики (флаги экспериментов), снятые одним чтением. */
export interface ExperimentFlags {
  readonly loopGuard: boolean
  /** Заморожено до живого A/B X9 (ARCH7 7.1): по умолчанию выключено. */
  readonly exploreScout: boolean
  /** Заморожено до живого A/B X9 (ARCH7 7.1): по умолчанию выключено. */
  readonly phaseCheckpoint: boolean
  readonly deltaRead: boolean
  readonly lazyTools: boolean
  /** ARCH7 7.6 (X1): маскирование устаревших результатов пачками (clearAtLeast). */
  readonly maskBatches: boolean
  /** ARCH7 7.6 (X8): автопродолжение в пределах TTL кэша провайдера. */
  readonly ttlContinuation: boolean
  /** ARCH7 7.6 (X3): карта репозитория в <state> в начале задачи. */
  readonly repoMapState: boolean
  /** ARCH7 7.6b (X7): усилие рассуждений по фазам (разведка — low, план и правка — medium). */
  readonly phaseEffort: boolean
  /** ARCH7 7.6b (X4): run_script в схемах хода (проектное переопределение — session.ts). Для effective-config. */
  readonly scriptTools: boolean
  /** ARCH7 7.6b (X10): grep_files mode "ast" в схемах хода. Для effective-config. */
  readonly structuralGrep: boolean
  /** X13: подбор контекста по релевантности (agent/context-methods.ts). */
  readonly relevanceRetrieval: boolean
  /** X14: сжатие хвоста хода дешёвой моделью вместо маскирования. */
  readonly cheapModelSummary: boolean
  /** X15: склейка повторных чтений одного файла. */
  readonly mergeRepeatReads: boolean
  /** X16: обрезка вывода > 4000 токенов с recall. */
  readonly truncateExpand: boolean
}

/** Настройки поступления результатов (ToolResultIngestor). */
export type IngestConfig = Readonly<Pick<HubConfig, "cleanResults" | "observationTools" | "noiseFilter" | "logSinceAuto" | "dedupResults" | "listMaxRows">>

const pickIngest = (config: HubConfig): IngestConfig => Object.freeze({
  cleanResults: config.cleanResults, observationTools: config.observationTools, noiseFilter: config.noiseFilter,
  logSinceAuto: config.logSinceAuto, dedupResults: config.dedupResults, listMaxRows: config.listMaxRows,
})

/**
 * Заводские настройки поступления (прямые вызовы ингестора без снимка хода).
 * ARCH7 R8+ (в): вычисляются при первом обращении, а не при загрузке модуля.
 */
let defaultIngestMemo: IngestConfig | null = null
export function defaultIngestConfig(): IngestConfig {
  return defaultIngestMemo ??= pickIngest(hubBuiltinDefaults())
}

/** Часть конфигурации хаба, нужная агенту (поступление результатов, индекс, каталоги). */
export interface HubConfigView {
  readonly ingest: IngestConfig
  readonly codeIndex: ReturnType<typeof resolveCodeIndexSettings>
  readonly allowedDirectories: readonly string[]
}

/** Подсказки системного промпта из настроек пользователя. */
export interface PromptSettings {
  readonly agentSystemPrompt: string | null | undefined
  readonly agentsGlobalFile: string | null
}

export interface SettingsSnapshot {
  /** Сырые настройки (бюджеты роутера, таймауты хода) — читает только buildTurnConfig. */
  readonly settings: UserSettings | undefined
  readonly postPatchCheck: boolean
  readonly patchReadCredit: boolean
  readonly codeIndex: ReturnType<typeof resolveCodeIndexSettings>
  /** Профиль экономии (настройки сжатия; НЕ режим — режим в ModeSelection). */
  readonly economyProfile: TokenEconomySettings
  readonly experiments: ExperimentFlags
  readonly prompt: PromptSettings
  readonly hub: HubConfigView
}

export function readExperimentFlags(): ExperimentFlags {
  return experimentFlagsFromProject(undefined)
}

/**
 * S21, Д16 (ТЗ §2.16): переопределение методик НАСТРОЙКАМИ ПРОЕКТА.
 * Приоритет: проект → env → пользователь. Это единственный способ доставить
 * руку B в хаб живого A/B: в s20 MCP_HUB_EXPERIMENT задавался в окружении
 * КЛИЕНТА (bench/hub-agent.mjs), а читался процессом ХАБА (experiments.ts,
 * process.env) — переменная до хаба не доходила, обе руки всех X1–X10 шли
 * на DEFAULT_EXPERIMENTS, и 11 экспериментов были A/A-прогонами.
 * settings.experiments проекта передаётся через PATCH /api/agent/projects/:id
 * (как hooks/maxIterations) и живёт ровно один ход (INIT снимка).
 */
export function experimentFlagsFromProject(projectExperiments: ProjectExperimentsOverride | undefined): ExperimentFlags {
  const enabled = (name: ExperimentName): boolean => {
    if (projectExperiments && projectExperiments.list) {
      // уровень проекта: exclusive (рука A/B живого A/B) — ТОЛЬКО этот список
      if (projectExperiments.exclusive) return projectExperiments.list.includes(name)
      // не-exclusive: проект ИЛИ env/пользователь
      if (projectExperiments.list.includes(name)) return true
    }
    return experimentEnabled(name)
  }
  return Object.freeze({
    loopGuard: enabled("loop-guard"),
    exploreScout: enabled("explore-scout"),
    phaseCheckpoint: enabled("phase-checkpoint"),
    deltaRead: enabled("delta-read"),
    lazyTools: enabled("lazy-tools"),
    maskBatches: enabled("mask-batches"),
    ttlContinuation: enabled("ttl-continuation"),
    repoMapState: enabled("repo-map-state"),
    phaseEffort: enabled("phase-effort"),
    scriptTools: enabled("script-tools"),
    structuralGrep: enabled("structural-grep"),
    relevanceRetrieval: enabled("relevance-retrieval"),
    cheapModelSummary: enabled("cheap-summary"),
    mergeRepeatReads: enabled("merge-repeat-reads"),
    truncateExpand: enabled("truncate-expand"),
  })
}

/** S21, Д16-бис: глобальные методики (каталог/инструменты хаба) видят переопределение проекта внутри fn. */
export function withProjectExperiments<T>(projectExperiments: ProjectExperimentsOverride | undefined, fn: () => T): T {
  return runWithTurnExperiments(projectExperiments, fn)
}

/** S21, Д16-бис: все методики (флаги хода + глобальные), включённые для хода с этим переопределением — для effective-config. */
export function enabledExperimentsForProject(projectExperiments: ProjectExperimentsOverride | undefined): string[] {
  return runWithTurnExperiments(projectExperiments, () => EXPERIMENT_NAMES.filter(n => experimentEnabled(n)))
}

/** S21, Д16: settings.experiments проекта (валидация — agent/store.ts). */
export interface ProjectExperimentsOverride {
  /** Список имён методик (после validateProjectExperiments — только известные). */
  readonly list: readonly string[]
  /** true — ТОЛЬКО этот список (аналог MCP_HUB_EXPERIMENT_EXCLUSIVE для проекта). */
  readonly exclusive: boolean
}

/**
 * Одна методика (одно чтение настроек) — внеходовые контуры, где нужен единственный флаг.
 * ARCH7 §2.5 (этап 7.5): и порт настроек хаба (SettingsPort), и встроенная консоль.
 */
export function readExperiment(name: ExperimentName): boolean {
  return experimentEnabled(name)
}

function viewOf(config: HubConfig): HubConfigView {
  return Object.freeze({
    ingest: pickIngest(config),
    codeIndex: resolveCodeIndexSettings(config.codeIndex),
    allowedDirectories: Object.freeze([...(config.allowedDirectories ?? [])]),
  })
}

/** Дефолт конфигурации хаба (сбой чтения конфигурации); собирается при первом сбое. */
let defaultHubViewMemo: HubConfigView | null = null
function defaultHubView(): HubConfigView {
  return defaultHubViewMemo ??= Object.freeze({ ingest: defaultIngestConfig(), codeIndex: resolveCodeIndexSettings(undefined), allowedDirectories: Object.freeze([]) as readonly string[] })
}

/** Свежая полная конфигурация хаба (серверы, каталоги) — внеходовые контуры и разбор областей файлов. */
export function readHubConfig(): HubConfig {
  return readConfig()
}

/** Свежая конфигурация хаба (одно чтение). */
export function readHubConfigView(): HubConfigView {
  try { return viewOf(readConfig()) } catch { return defaultHubView() }
}

/**
 * ARCH7 §2.5 (этап 7.5): слой настроек пользователя без подмены сбоя дефолтами —
 * для порта настроек хаба (lib/mcp-hub/settings-port.ts) и делегирования, которые
 * до этапа звали readSettings() напрямую: сбой чтения ведёт себя как прежде.
 */
export function readHubUserSettings(): UserSettings {
  return readSettings()
}

/** Свежие настройки пользователя (сбой → undefined, вызывающий берёт дефолты). */
export function readUserSettings(): UserSettings | undefined {
  try { return readSettings() } catch { return undefined }
}

/** Снимок из уже прочитанных настроек (INIT хода передаёт свои).
 * S21, Д16: projectExperiments — переопределение методик проекта (приоритет
 * проект → env → пользователь), см. experimentFlagsFromProject. */
export function snapshotFromSettings(settings: UserSettings | undefined, hub: HubConfigView = readHubConfigView(), projectExperiments?: ProjectExperimentsOverride): SettingsSnapshot {
  return Object.freeze({
    settings,
    postPatchCheck: settings?.postPatchCheck !== false,
    patchReadCredit: settings?.patchReadCredit !== false,
    codeIndex: resolveCodeIndexSettings(settings?.codeIndex),
    economyProfile: resolveTokenEconomy(settings?.tokenEconomy),
    experiments: experimentFlagsFromProject(projectExperiments),
    prompt: Object.freeze({ agentSystemPrompt: settings?.agentSystemPrompt, agentsGlobalFile: settings?.agentsGlobalFile ?? null }),
    hub,
  })
}

/** Настройки кодового индекса из свежих настроек пользователя. */
export function readCodeIndexSettings(): ReturnType<typeof resolveCodeIndexSettings> {
  return resolveCodeIndexSettings(readUserSettings()?.codeIndex)
}

/** Свежий полный снимок. */
export function readSettingsSnapshot(): SettingsSnapshot {
  return snapshotFromSettings(readUserSettings())
}

/** Профиль экономии из свежих настроек (внеходовые контуры UI). */
export function readTokenEconomyProfile(): TokenEconomySettings {
  return resolveTokenEconomy(readUserSettings()?.tokenEconomy)
}

/** Сырой профиль экономии из настроек — для хеша кэша сводок (как прежде readSettings().tokenEconomy). */
export function readRawTokenEconomy(): UserSettings["tokenEconomy"] {
  return readUserSettings()?.tokenEconomy
}
