import fs from "node:fs"
import path from "node:path"

import { getHubHome } from "./cache-dir"
import { buildAllowedUrlPatterns } from "./path-guard"
import { DEFAULT_AGENT_MAX_ITERATIONS, MARATHON_HINT_ITERATIONS, ROUTER_DIRECT_BUDGET_CALLS, ROUTER_DIRECT_BUDGET_TOKENS } from "./defaults/agent-limits"
import { DEFAULT_MEMORY_GUARD_SETTINGS } from "./types"
import type {
  AuthConfig,
  ExternalTokenConfig,
  LlmProxySettings,
  DescriptionMode,
  HubConfig,
  SchemaMode,
  MemoryGuardSettings,
  SearchSettings,
  CodeIndexSettings,
  ServerConfig,
  ToolExposureMode,
  ToolSettings,
  UserSettings,
} from "./types"
import { resolveObservationPatterns } from "./tool-classes"
import { readUserServers } from "./sources/user-servers"
import { DEFAULT_EXPERIMENTS, EXPERIMENTS_REVISION, normalizeSavedExperiments } from "./defaults/experiments"
import { migrateStoredTokenEconomy } from "./defaults/token-economy-migration"
import { isPlaywrightServer, resolvePlaywrightPanel, type PlaywrightPanelSettings } from "./defaults/playwright-panel"
import { DEFAULT_CODE_INDEX_SETTINGS } from "./types"
import { migrateAuthConfig, withPrimaryToken } from "./external/tokens"

/** Имена заводских серверов (mcp-servers.json) — для запрета коллизий и режима read-only в UI. */
export function factoryServerNames(): string[] {
  return Object.keys(readBaseConfig().mcpServers)
}

/** true, если сервер определён в заводском mcp-servers.json (а не в user-servers.json). */
export function isFactoryServer(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(readBaseConfig().mcpServers, name)
}

/**
 * Two-file persistence model:
 *
 * 1. mcp-servers.json (project root) — FACTORY DEFAULTS: server definitions
 *    plus default settings. The hub never writes to it, so updating the code
 *    (git pull / new ZIP) can no longer wipe user settings.
 *
 * 2. .mcp-hub/settings.json — USER SETTINGS overlay: allowed directories,
 *    tool checkboxes, description overrides, modes, presets, enabled
 *    flags. Lives in the PROJECT directory (next to .mcp-hub-cache/), so it
 *    survives restarts and travels with the project when it is copied or
 *    exported as a ZIP. Because the overlay is a separate file, updating the
 *    code still cannot wipe it. Location can be overridden with the
 *    MCP_HUB_HOME env var. Этот файл НЕ в .gitignore — иначе выгрузка ZIP
 *    теряла бы все настройки (все MCP выключены, пресет сбит на custom).
 *
 * 3. .mcp-hub/auth.local.json — СЕКРЕТ: секция auth (Bearer-токен эндпоинта).
 *    Единственная часть настроек, которая НЕ должна уезжать вместе с копией
 *    проекта, поэтому вынесена из settings.json в отдельный игнорируемый файл.
 *    На новой машине токена нет — auth просто выключен, пока его не включат
 *    заново. Старые settings.json с секцией auth миграция переносит сюда сама.
 *
 * "Reset to defaults" удаляет overlay и локальный файл с токеном.
 */

const CONFIG_FILE = path.join(process.cwd(), "mcp-servers.json")

/** Absolute path to the factory-defaults file — used by the hot-reload watcher. */
export function configFilePath(): string {
  return CONFIG_FILE
}

function settingsDir(): string {
  return getHubHome()
}

export function settingsFilePath(): string {
  return path.join(settingsDir(), "settings.json")
}

/** Локальный файл с секретом (Bearer-токен). Не переносится вместе с проектом. */
export function authFilePath(): string {
  return path.join(settingsDir(), "auth.local.json")
}

/** Default cap on tool result size (characters) — protects context from huge outputs. */
export const DEFAULT_MAX_RESULT_CHARS: number | null = null

/**
 * Сколько строк/элементов оставлять в результате list_*-инструмента при
 * агрессивном схлопывании (схема + первые N + «…ещё M» с read_more). 0 = выкл.
 */
export const DEFAULT_LIST_MAX_ROWS: number | null = null

/** Дефолтная максимальная ширина полного скриншота перед отправкой агенту (даунскейл). */
export const DEFAULT_SCREENSHOT_MAX_WIDTH = 1024
/** Дефолтное качество jpeg при перекодировании полного скриншота. */
export const DEFAULT_SCREENSHOT_JPEG_QUALITY = 70

/** Нормализует ширину даунскейла скриншота: положительное целое либо null (выкл.). */
export function resolveScreenshotMaxWidth(value: unknown): number | null {
  if (value === null || value === 0) return null
  if (typeof value === "number" && Number.isFinite(value) && value >= 320) return Math.floor(value)
  return DEFAULT_SCREENSHOT_MAX_WIDTH
}

/** Нормализует качество jpeg скриншота в диапазон 30–95. */
export function resolveScreenshotJpegQuality(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.min(95, Math.max(30, Math.round(value)))
  return DEFAULT_SCREENSHOT_JPEG_QUALITY
}

/**
 * Дефолты каскадного поиска. Порог BM25 и веса гибрида подобраны перебором
 * на размеченном наборе (scripts/eval-search.ts, `pnpm eval:sweep`):
 * threshold=0.35 + равные веса дают лучший MRR (0.910) и recall@3 (97.1%)
 * при этом уводят на дорогой уровень 2 заметно меньше запросов (14 из 35
 * против 23), т.к. уверенные лексические ответы отсекаются раньше. Выше
 * порога лексический ответ считается достаточно уверенным, чтобы не
 * запускать семантику.
 */
const DEFAULT_SEARCH_SETTINGS: SearchSettings = {
  semanticEnabled: true,
  // По умолчанию выключено: снятая галочка семантики должна освобождать не только
  // ОЗУ, но и ~507 МБ на диске, иначе model.onnx лежит в кэше мёртвым грузом.
  semanticKeepModelOnDisk: false,
  lexicalConfidenceThreshold: 0.35,
  hybridWeights: { lexical: 0.5, vector: 0.5 },
  synonyms: [],
}

// Дефолты гейта по ОЗУ живут в types.ts (клиентский бандл не тянет node:fs),
// а здесь только реэкспортируются — чтобы у сервера и дашборда были одни числа.
export { DEFAULT_MEMORY_GUARD_SETTINGS }

/** Мержит частичные настройки гейта поверх дефолтов с клампингом диапазонов. */
export function resolveMemoryGuardSettings(partial?: Partial<MemoryGuardSettings> | null): MemoryGuardSettings {
  const d = DEFAULT_MEMORY_GUARD_SETTINGS
  if (!partial || typeof partial !== "object") return { ...d }
  // Резерв 0 разрешён осознанно: это «проверять только оценку задачи». Верхняя
  // граница 8192 не даёт запретом на всё превратить гейт в глухую стену.
  const reserveMb =
    typeof partial.reserveMb === "number" && Number.isFinite(partial.reserveMb)
      ? Math.min(8192, Math.max(0, Math.round(partial.reserveMb)))
      : d.reserveMb
  // Нижняя граница 32 МБ: оценка «0 МБ на задачу» отключила бы половину гейта
  // молча, что хуже явного enabled:false.
  const taskEstimateMb =
    typeof partial.taskEstimateMb === "number" && Number.isFinite(partial.taskEstimateMb)
      ? Math.min(8192, Math.max(32, Math.round(partial.taskEstimateMb)))
      : d.taskEstimateMb
  return {
    enabled: partial.enabled !== false,
    reserveMb,
    taskEstimateMb,
  }
}

/** Мержит частичные настройки гибридного кодового индекса поверх дефолтов. */
export function resolveCodeIndexSettings(partial?: Partial<CodeIndexSettings> | null): CodeIndexSettings {
  const d = DEFAULT_CODE_INDEX_SETTINGS
  if (!partial || typeof partial !== "object") return { ...d }
  const threshold =
    typeof partial.skeletonReadThresholdLines === "number" && Number.isFinite(partial.skeletonReadThresholdLines)
      ? Math.min(5000, Math.max(0, Math.round(partial.skeletonReadThresholdLines)))
      : d.skeletonReadThresholdLines
  const maxFileBytes =
    typeof partial.maxFileBytes === "number" && Number.isFinite(partial.maxFileBytes) && partial.maxFileBytes >= 16 * 1024
      ? Math.min(16 * 1024 * 1024, Math.round(partial.maxFileBytes))
      : d.maxFileBytes
  return {
    enabled: partial.enabled !== false,
    skeletonReadThresholdLines: threshold,
    hybridLazyExternalMcp: partial.hybridLazyExternalMcp !== false,
    maxFileBytes,
  }
}

/** Мержит частичные настройки поиска поверх дефолтов с валидацией диапазонов. */
export function resolveSearchSettings(partial?: Partial<SearchSettings> | null): SearchSettings {
  const d = DEFAULT_SEARCH_SETTINGS
  if (!partial || typeof partial !== "object") return { ...d, hybridWeights: { ...d.hybridWeights } }
  const threshold =
    typeof partial.lexicalConfidenceThreshold === "number" &&
    partial.lexicalConfidenceThreshold >= 0 &&
    partial.lexicalConfidenceThreshold <= 1
      ? partial.lexicalConfidenceThreshold
      : d.lexicalConfidenceThreshold
  const wLex =
    typeof partial.hybridWeights?.lexical === "number" && partial.hybridWeights.lexical >= 0
      ? partial.hybridWeights.lexical
      : d.hybridWeights.lexical
  const wVec =
    typeof partial.hybridWeights?.vector === "number" && partial.hybridWeights.vector >= 0
      ? partial.hybridWeights.vector
      : d.hybridWeights.vector
  return {
    semanticEnabled: partial.semanticEnabled !== false,
    // Здесь сравнение с true, а не `!== false`: дефолт этой галочки — выключено,
    // поэтому отсутствующее значение должно давать false.
    semanticKeepModelOnDisk: partial.semanticKeepModelOnDisk === true,
    lexicalConfidenceThreshold: threshold,
    hybridWeights: { lexical: wLex, vector: wVec },
    synonyms: Array.isArray(partial.synonyms)
      ? partial.synonyms.filter((g) => Array.isArray(g) && g.every((t) => typeof t === "string"))
      : [],
  }
}

/**
 * Заводские значения конфигурации. ARCH7 R8+ (в): верхний уровень модуля не
 * читает импорты, поэтому объект собирается при первом обращении (один раз;
 * `process.cwd()` берётся в момент первого чтения конфигурации).
 */
let builtinDefaultsMemo: HubConfig | null = null
function builtinDefaults(): HubConfig {
  return builtinDefaultsMemo ??= {
    playwrightPanel: resolvePlaywrightPanel(undefined),
    llmProxy: { enabled: false, url: "", bypassLocalhost: true },
    allowedDirectories: [process.cwd()],
    dirsEnforced: true,
    allowedOrigins: [],
    originsEnforced: true,
    // Консоль по умолчанию закрыта: доступ к оболочке машины опаснее любого другого
    // встроенного инструмента, поэтому включается только вручную галочкой в UI.
    bashEnabled: false,
    // ТЗ-5 (S5-hard, решение владельца 17.11.2026): файрвол прямых чтений
    // оркестратора ROUTER включён ПО УМОЛЧАНИЮ (логика обратная bashEnabled:
    // это экономия и защита окна, а не доступ к оболочке машины).
    routerReadFirewall: true,
    // ТЗ-5 (c12): пороги бюджета ПРЯМОГО взаимодействия оркестратора (чтения +
    // консоль) и марафонский чекпойнт. Дефолты и обоснование чисел —
    // agent/classify.ts и agent/turn-budget.ts; здесь — заводские значения.
    routerDirectBudgetTokens: ROUTER_DIRECT_BUDGET_TOKENS,
    routerDirectBudgetCalls: ROUTER_DIRECT_BUDGET_CALLS,
    marathonHintIterations: MARATHON_HINT_ITERATIONS,
    // ТЗ-5 (c13, новация 2 «Zero-RTT Post-Patch Micro-Check»): мгновенная
    // проверка синтаксиса затронутого файла после apply_patch — диагностика
    // дописывается прямо в ответ инструмента, экономя итерации
    // «правка → запуск команды → снова правка». Отсутствие поля = ВКЛЮЧЕНА.
    postPatchCheck: true,
    // ТЗ-5 (c13, новация 3 «Patch-Earned Micro-Credit»): каждый успешный
    // apply_patch даёт оркестратору ROUTER один целевой кредит на узкое
    // чтение (read_file_range ≤ 80 строк) изменённого файла — финальная
    // полировка не поднимает воркера ради 20 соседних строк. Отсутствие
    // поля = ВКЛЮЧЕНО.
    patchReadCredit: true,
    auth: { enabled: false, token: null },
    descriptionMode: "compact",
    schemaMode: "compact",
    toolExposureMode: "all",
    maxResultChars: DEFAULT_MAX_RESULT_CHARS,
    cleanResults: true,
    serverAliases: true,
    activePreset: null,
    toolSettings: {},
    search: DEFAULT_SEARCH_SETTINGS,
    memoryGuard: DEFAULT_MEMORY_GUARD_SETTINGS,
    lazyStart: false,
    idleShutdownMinutes: null,
    observationTools: undefined,
    listMaxRows: DEFAULT_LIST_MAX_ROWS,
    logSinceAuto: true,
    toolListShortenUnchanged: true,
    delegateExternalEnabled: true,
    noiseFilter: true,
    dedupResults: true,
    screenshotDiff: true,
    screenshotMaxWidth: DEFAULT_SCREENSHOT_MAX_WIDTH,
    screenshotJpegQuality: DEFAULT_SCREENSHOT_JPEG_QUALITY,
    mcpServers: {},
  }
}

/** Нормализует значение listMaxRows: неотрицательное целое либо null (выкл.). */
function resolveListMaxRows(value: unknown): number | null {
  if (value === null) return null
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value)
  return DEFAULT_LIST_MAX_ROWS
}

/** Положительное целое с дефолтом (числовые настройки хаба); allowZero — для выключаемых нулём. */
function resolvePositiveInt(value: unknown, fallback: number, allowZero = false): number {
  if (typeof value === "number" && Number.isFinite(value) && (allowZero ? value >= 0 : value > 0)) return Math.floor(value)
  return fallback
}

/**
 * Нормализует idle-shutdown (минуты): положительное целое = таймаут, 0/null =
 * выключено. Дробные и отрицательные значения трактуются как «выключено».
 */
function resolveIdleShutdownMinutes(value: unknown): number | null {
  if (value === null || value === 0) return null
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) return Math.floor(value)
  return null
}

/**
 * Нормализует предел итераций Coding Agent за ход: положительное целое или
 * заводской дефолт. null/мусор = дефолт — кнопка «Сброс» в UI пишет null.
 */
export function resolveAgentMaxIterations(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) return Math.floor(value)
  return DEFAULT_AGENT_MAX_ITERATIONS
}

/** Дефолт лимита длительности хода (ревью c4, P1 «предел хода»). */
const DEFAULT_AGENT_TURN_TIMEOUT_MINUTES = 15

/**
 * Нормализует лимит длительности хода Coding Agent в минутах (ревью c4):
 * положительное целое или дефолт 15. null/мусор = дефолт.
 */
export function resolveAgentTurnTimeoutMinutes(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) return Math.floor(value)
  return DEFAULT_AGENT_TURN_TIMEOUT_MINUTES
}

/**
 * Нормализует путь глобального файла инструкций агента (ревью c4, P0-2):
 * непустая строка-путь или null.
 */
export function resolveAgentsGlobalFile(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim()
  return null
}

/**
 * Предупреждение, если заводской mcp-servers.json не найден (ТЗ этап C, п.6).
 * Без файла хаб молча стартует без серверов: у проекта нет ни файловых, ни
 * других инструментов. Путь берётся из MCP_HUB_CONFIG либо из рабочей папки процесса.
 */
export function factoryConfigWarning(file: string = process.env.MCP_HUB_CONFIG ?? CONFIG_FILE): string | null {
  if (fs.existsSync(file)) return null
  return `Заводской файл mcp-servers.json не найден (${file}): хаб запущен без MCP-серверов. Скопируйте файл в рабочую папку процесса или укажите его через MCP_HUB_CONFIG.`
}

/** Reads the factory-defaults file (mcp-servers.json). Never mutated by the hub. */
/* ------------------------------------------------------------------------- *
 * Правка 10 ревью tz13-c3: кэш чтения настроек по (mtime, size).             *
 * readSettings()/readConfig() зовутся в горячем цикле агента:              *
 * experimentEnabled ×1–2 и resolveTokenEconomy ×3 на вызов инструмента,     *
 * applyExistingEconomy — readConfig на каждый запрос. Каждое чтение         *
 * синхронно трогало ФС (readFileSync + statSync по каждой разрешённой       *
 * папке) и парсило JSON. Теперь повторные чтения с тем же mtime отдаются     *
 * из памяти; любая запись (persistSettings) или внешняя правка файла         *
 * (обновлятор) меняет mtime — кэш инвалидируется сам.                        *
 * ------------------------------------------------------------------------- */
interface MtimeCacheEntry<T> {
  key: string
  value: T
}

/** Ключ свежести файла: путь + (mtimeMs, size) либо маркер отсутствия.
 *  Путь обязателен: тесты переключают MCP_HUB_HOME/MCP_HUB_CONFIG, и два
 *  разных файла с одинаковым mtime+размером не должны делить кэш. */
function fileFreshnessKey(file: string): string {
  try {
    const st = fs.statSync(file)
    return `${file}:${st.mtimeMs}:${st.size}`
  } catch {
    return `${file}:missing`
  }
}

let baseConfigCache: MtimeCacheEntry<HubConfig> | null = null
let settingsCache: MtimeCacheEntry<UserSettings | null> | null = null

function readBaseConfig(): HubConfig {
  const file = process.env.MCP_HUB_CONFIG ?? CONFIG_FILE
  const key = fileFreshnessKey(file)
  if (baseConfigCache?.key === key) return baseConfigCache.value
  const value = parseBaseConfig(file)
  baseConfigCache = { key, value }
  return value
}

function parseBaseConfig(file: string): HubConfig {
  try {
    const raw = fs.readFileSync(file, "utf-8")
    const parsed = JSON.parse(raw) as Partial<HubConfig>
    return {
      playwrightPanel: resolvePlaywrightPanel(parsed.playwrightPanel),
      llmProxy: parsed.llmProxy ?? builtinDefaults().llmProxy,
      allowedDirectories: Array.isArray(parsed.allowedDirectories)
        ? parsed.allowedDirectories
        : builtinDefaults().allowedDirectories,
      // Отсутствие поля в настройках прошлой версии = проверка ВКЛЮЧЕНА, как и у
      // сайтов ниже: иначе обновление хаба молча открыло бы все диски.
      dirsEnforced: parsed.dirsEnforced !== false,
      allowedOrigins: Array.isArray(parsed.allowedOrigins)
        ? parsed.allowedOrigins.filter((o): o is string => typeof o === "string")
        : [],
      // Отсутствие поля в файле настроек прошлой версии = проверка ВКЛЮЧЕНА.
      // Иначе обновление хаба молча снимало бы ограничение по сайтам.
      originsEnforced: parsed.originsEnforced !== false,
      // Здесь логика ОБРАТНАЯ галочкам выше: отсутствие поля = консоль ЗАКРЫТА.
      // Открыть оболочку можно только явным true, иначе апгрейд хаба или чужой
      // файл настроек без этого поля дал бы доступ к командам по умолчанию.
      bashEnabled: parsed.bashEnabled === true,
      // ТЗ-5 (S5-hard): отсутствие поля = файрвол ВКЛЮЧЁН (решение владельца
      // 17.11.2026); выключить можно только явным false.
      routerReadFirewall: parsed.routerReadFirewall !== false,
      routerDirectBudgetTokens: resolvePositiveInt(parsed.routerDirectBudgetTokens, ROUTER_DIRECT_BUDGET_TOKENS),
      routerDirectBudgetCalls: resolvePositiveInt(parsed.routerDirectBudgetCalls, ROUTER_DIRECT_BUDGET_CALLS),
      marathonHintIterations: resolvePositiveInt(parsed.marathonHintIterations, MARATHON_HINT_ITERATIONS, true),
      postPatchCheck: parsed.postPatchCheck !== false,
      patchReadCredit: parsed.patchReadCredit !== false,
      auth: {
        enabled: parsed.auth?.enabled === true,
        token: typeof parsed.auth?.token === "string" ? parsed.auth.token : null,
      },
      descriptionMode: parsed.descriptionMode === "full" ? "full" : "compact",
      schemaMode:
        parsed.schemaMode === "full" ? "full" : parsed.schemaMode === "minimal" ? "minimal" : "compact",
      toolExposureMode: parsed.toolExposureMode === "hybrid" ? "hybrid" : "all",
      maxResultChars:
        typeof parsed.maxResultChars === "number" && parsed.maxResultChars >= 0
          ? parsed.maxResultChars
          : parsed.maxResultChars === null
            ? null
            : DEFAULT_MAX_RESULT_CHARS,
      cleanResults: parsed.cleanResults !== false,
      serverAliases: parsed.serverAliases !== false,
      activePreset: typeof parsed.activePreset === "string" ? parsed.activePreset : null,
      toolSettings: parsed.toolSettings && typeof parsed.toolSettings === "object" ? parsed.toolSettings : {},
      search: resolveSearchSettings(parsed.search),
      memoryGuard: resolveMemoryGuardSettings(parsed.memoryGuard),
      lazyStart: parsed.lazyStart === true,
      idleShutdownMinutes: resolveIdleShutdownMinutes(parsed.idleShutdownMinutes),
      observationTools: resolveObservationPatterns(parsed.observationTools),
      listMaxRows: resolveListMaxRows(parsed.listMaxRows),
      logSinceAuto: parsed.logSinceAuto !== false,
      toolListShortenUnchanged: parsed.toolListShortenUnchanged !== false,
      delegateExternalEnabled: parsed.delegateExternalEnabled !== false,
      noiseFilter: parsed.noiseFilter !== false,
      dedupResults: parsed.dedupResults !== false,
      screenshotDiff: parsed.screenshotDiff !== false,
      screenshotMaxWidth: resolveScreenshotMaxWidth(parsed.screenshotMaxWidth),
      screenshotJpegQuality: resolveScreenshotJpegQuality(parsed.screenshotJpegQuality),
      mcpServers: parsed.mcpServers ?? {},
    }
  } catch {
    return builtinDefaults()
  }
}

/** Читает секцию auth из локального файла с секретом. */
function readAuthFile(): AuthConfig | null {
  try {
    const raw = fs.readFileSync(authFilePath(), "utf-8")
    const parsed = JSON.parse(raw) as Partial<AuthConfig>
    if (!parsed || typeof parsed !== "object") return null
    // ARCH7 §2.3 (этап 7.4): список токенов с профилями; прежний единственный
    // токен мигрирует в запись legacy с профилем trusted.
    return migrateAuthConfig(parsed)
  } catch {
    return null
  }
}

function persistAuth(auth: AuthConfig | undefined): void {
  try {
    fs.mkdirSync(settingsDir(), { recursive: true })
    if (!auth || (auth.enabled !== true && !auth.token && !auth.tokens?.length)) {
      fs.rmSync(authFilePath(), { force: true })
      return
    }
    fs.writeFileSync(authFilePath(), JSON.stringify(auth, null, 2) + "\n", "utf-8")
  } catch {
    // Read-only FS or permission issue: keep working with in-memory state.
  }
}

function readSettingsFile(): UserSettings | null {
  // Ключ свежести включает и локальный файл секрета: auth.local.json меняется
  // отдельно от settings.json (включение токена), а сливается в результат здесь.
  const key = `${fileFreshnessKey(settingsFilePath())}|${fileFreshnessKey(authFilePath())}`
  if (settingsCache?.key === key) return settingsCache.value
  const value = parseSettingsFile()
  settingsCache = { key, value }
  return value
}

function parseSettingsFile(): UserSettings | null {
  try {
    const raw = fs.readFileSync(settingsFilePath(), "utf-8")
    const parsed = JSON.parse(raw) as UserSettings
    if (!parsed || typeof parsed !== "object") return null
    // settings.json travels with ZIPs. Paths from the previous machine cannot
    // be passed to server-filesystem: it exits if none of its roots exist.
    let repairedDirectories = false
    if (Array.isArray(parsed.allowedDirectories)) {
      const available = parsed.allowedDirectories.filter((dir): dir is string => {
        if (typeof dir !== "string" || !path.isAbsolute(dir)) return false
        try {
          if (!fs.statSync(dir).isDirectory()) return false
          fs.accessSync(dir, fs.constants.R_OK)
          return true
        } catch {
          return false
        }
      })
      const directories = available.length > 0 ? available : [process.cwd()]
      repairedDirectories = directories.length !== parsed.allowedDirectories.length ||
        directories.some((dir, index) => dir !== parsed.allowedDirectories![index])
      if (repairedDirectories) parsed.allowedDirectories = directories
    }
    // Миграция: раньше секция auth лежала прямо в settings.json. Переносим её в
    // локальный файл один раз, чтобы токен не уехал с копией проекта.
    if (parsed.auth && !fs.existsSync(authFilePath())) {
      persistAuth(migrateAuthConfig(parsed.auth))
      repairedDirectories = true
    }
    // ARCH7 7.1: профиль экономии без удалённых полей абляции; список
    // методик до заморозки explore-scout/phase-checkpoint — без них (тогда они
    // стояли по умолчанию, а не по выбору владельца).
    const economy = migrateStoredTokenEconomy(parsed.tokenEconomy)
    if (economy) { parsed.tokenEconomy = economy; repairedDirectories = true }
    if (Array.isArray(parsed.experiments) && !(typeof parsed.experimentsRevision === "number" && parsed.experimentsRevision >= EXPERIMENTS_REVISION)) {
      parsed.experiments = normalizeSavedExperiments(parsed.experiments, parsed.experimentsRevision)
      parsed.experimentsRevision = EXPERIMENTS_REVISION
      repairedDirectories = true
    }
    if (repairedDirectories) {
      persistSettings(parsed)
    }
    const auth = readAuthFile()
    return auth ? { ...parsed, auth } : { ...parsed, auth: undefined }
  } catch {
    return null
  }
}

/**
 * Пишет overlay без секции auth: токен живёт отдельно (auth.local.json), иначе
 * трекаемый settings.json утаскивал бы секрет в git/ZIP.
 */
function persistSettings(settings: UserSettings): void {
  try {
    fs.mkdirSync(settingsDir(), { recursive: true })
    const rest = { ...settings }
    delete rest.auth
    fs.writeFileSync(settingsFilePath(), JSON.stringify(rest, null, 2) + "\n", "utf-8")
  } catch {
    // Read-only FS or permission issue: keep working with in-memory state.
  } finally {
    // Правка 10: после записи (в т.ч. миграции внутри чтения) кэш обязан
    // пересчитаться — mtime изменился, но в пределах одной наносекунды
    // statNs мог бы совпасть, поэтому сбрасываем явно.
    settingsCache = null
  }
}

/**
 * One-time migration: when no overlay exists yet, seed it from the user-level
 * fields of mcp-servers.json (older hub versions stored everything there).
 * Directories that don't exist on THIS machine (e.g. paths from another
 * computer or the v0 sandbox) are dropped, falling back to cwd.
 */
function migrateFromBase(base: HubConfig): UserSettings {
  const existingDirs = (base.allowedDirectories ?? []).filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory()
    } catch {
      return false
    }
  })
  const serverEnabled: Record<string, boolean> = {}
  for (const [name, server] of Object.entries(base.mcpServers)) {
    if (server.enabled !== undefined) serverEnabled[name] = server.enabled !== false
  }
  const settings: UserSettings = {
    playwrightPanel: base.playwrightPanel,
    llmProxy: base.llmProxy,
    allowedDirectories: existingDirs.length > 0 ? existingDirs : [process.cwd()],
    auth: base.auth,
    descriptionMode: base.descriptionMode,
    schemaMode: base.schemaMode,
    toolExposureMode: base.toolExposureMode,
    maxResultChars: base.maxResultChars,
    cleanResults: base.cleanResults,
    serverAliases: base.serverAliases,
    activePreset: base.activePreset,
    toolSettings: base.toolSettings,
    serverEnabled,
    lazyStart: base.lazyStart,
    idleShutdownMinutes: base.idleShutdownMinutes,
    observationTools: base.observationTools,
    listMaxRows: base.listMaxRows,
    logSinceAuto: base.logSinceAuto,
    toolListShortenUnchanged: base.toolListShortenUnchanged,
    delegateExternalEnabled: base.delegateExternalEnabled,
    routerReadFirewall: base.routerReadFirewall !== false,
    routerDirectBudgetTokens: base.routerDirectBudgetTokens ?? ROUTER_DIRECT_BUDGET_TOKENS,
    routerDirectBudgetCalls: base.routerDirectBudgetCalls ?? ROUTER_DIRECT_BUDGET_CALLS,
    marathonHintIterations: base.marathonHintIterations ?? MARATHON_HINT_ITERATIONS,
    postPatchCheck: base.postPatchCheck !== false,
    patchReadCredit: base.patchReadCredit !== false,
    noiseFilter: base.noiseFilter,
    dedupResults: base.dedupResults,
    screenshotDiff: base.screenshotDiff,
    screenshotMaxWidth: base.screenshotMaxWidth,
    screenshotJpegQuality: base.screenshotJpegQuality,
  }
  persistSettings(settings)
  persistAuth(settings.auth)
  return settings
}

/** Reads the user-settings overlay, seeding it from the base config on first run. */
export function writeTokenEconomy(value: import("./agent/token-economy-settings").TokenEconomySettings): HubConfig {
  return updateSettings(s => { s.tokenEconomy = value })
}

export function writeAgentSystemPrompt(value: string | null): HubConfig {
  return updateSettings((settings) => { settings.agentSystemPrompt = value })
}

export function readSettings(): UserSettings {
  return readSettingsFile() ?? migrateFromBase(readBaseConfig())
}

/** Effective config = factory defaults overridden by persisted user settings. */
export function readConfig(): HubConfig {
  const base = readBaseConfig()
  const s = readSettings()
  const mcpServers: Record<string, ServerConfig> = {}
  for (const [name, server] of Object.entries(base.mcpServers)) {
    const enabledOverride = s.serverEnabled?.[name]
    mcpServers[name] = enabledOverride === undefined ? server : { ...server, enabled: enabledOverride }
  }
  // Пользовательские серверы (ТЗ «Источники инструментов» п.1.1): отдельный
  // нетрекаемый user-servers.json, сливается ПОСЛЕ заводских. Коллизия имён
  // невозможна (createUserServer запрещает), но на случай ручной правки файла
  // заводское определение побеждает — пользовательская запись игнорируется.
  for (const [name, server] of Object.entries(readUserServers())) {
    if (mcpServers[name]) continue
    const enabledOverride = s.serverEnabled?.[name]
    mcpServers[name] = enabledOverride === undefined ? server : { ...server, enabled: enabledOverride }
  }
  const panel = resolvePlaywrightPanel(s.playwrightPanel ?? base.playwrightPanel)
  for (const [name, server] of Object.entries(mcpServers)) {
    mcpServers[name] = { ...server, playwrightPanel: panel.enabled && isPlaywrightServer(name, server) ? panel : undefined }
  }
  return {
    playwrightPanel: panel,
    llmProxy: s.llmProxy ?? base.llmProxy,
    allowedDirectories: Array.isArray(s.allowedDirectories) ? s.allowedDirectories : base.allowedDirectories,
    dirsEnforced: s.dirsEnforced ?? base.dirsEnforced ?? true,
    allowedOrigins: Array.isArray(s.allowedOrigins) ? s.allowedOrigins : (base.allowedOrigins ?? []),
    originsEnforced: s.originsEnforced ?? base.originsEnforced ?? true,
    // Консоль: включённой считается только явная true в любом из слоёв.
    bashEnabled: (s.bashEnabled ?? base.bashEnabled) === true,
    // ТЗ-5 (S5-hard): файрвол чтений ROUTER — наоборот, включён по умолчанию
    // (отсутствие в обоих слоях = true); выключается только явным false.
    routerReadFirewall: (s.routerReadFirewall ?? base.routerReadFirewall) !== false,
    routerDirectBudgetTokens: resolvePositiveInt(s.routerDirectBudgetTokens, base.routerDirectBudgetTokens ?? ROUTER_DIRECT_BUDGET_TOKENS),
    routerDirectBudgetCalls: resolvePositiveInt(s.routerDirectBudgetCalls, base.routerDirectBudgetCalls ?? ROUTER_DIRECT_BUDGET_CALLS),
    marathonHintIterations: resolvePositiveInt(s.marathonHintIterations, base.marathonHintIterations ?? MARATHON_HINT_ITERATIONS, true),
    postPatchCheck: (s.postPatchCheck ?? base.postPatchCheck) !== false,
    patchReadCredit: (s.patchReadCredit ?? base.patchReadCredit) !== false,
    // Единственный источник auth — локальный auth.local.json (через readSettings).
    // Fallback на mcp-servers.json намеренно убран: этот файл трекается, и токен
    // из него уехал бы вместе с копией проекта.
    auth: s.auth ?? { enabled: false, token: null },
    tokenEconomy: s.tokenEconomy,
    // ТЗ(13): методики экономии из галочек UI (объединение с env — в experimentEnabled).
    // Правка 3 ревью: поле по умолчанию — измеренные методики (H2, H4, H3),
    // чтобы новые установки получали их без ручной правки settings.json.
    // Явно сохранённый список (даже пустой) уважается как выбор владельца.
    experiments: Array.isArray(s.experiments) ? normalizeSavedExperiments(s.experiments, s.experimentsRevision) : [...DEFAULT_EXPERIMENTS],
    descriptionMode: s.descriptionMode ?? base.descriptionMode,
    schemaMode: s.schemaMode ?? base.schemaMode,
    toolExposureMode: s.toolExposureMode ?? base.toolExposureMode,
    maxResultChars: s.maxResultChars === undefined ? base.maxResultChars : s.maxResultChars,
    cleanResults: s.cleanResults ?? base.cleanResults,
    serverAliases: s.serverAliases ?? base.serverAliases,
    activePreset: s.activePreset === undefined ? base.activePreset : s.activePreset,
    toolSettings: s.toolSettings ?? base.toolSettings,
    search: resolveSearchSettings({ ...(base.search ?? {}), ...(s.search ?? {}) }),
    memoryGuard: resolveMemoryGuardSettings({ ...(base.memoryGuard ?? {}), ...(s.memoryGuard ?? {}) }),
    codeIndex: resolveCodeIndexSettings({ ...(base.codeIndex ?? {}), ...(s.codeIndex ?? {}) }),
    lazyStart: s.lazyStart === undefined ? base.lazyStart : s.lazyStart === true,
    idleShutdownMinutes:
      s.idleShutdownMinutes === undefined
        ? base.idleShutdownMinutes
        : resolveIdleShutdownMinutes(s.idleShutdownMinutes),
    observationTools:
      resolveObservationPatterns(s.observationTools) ?? base.observationTools,
    listMaxRows: s.listMaxRows === undefined ? base.listMaxRows : resolveListMaxRows(s.listMaxRows),
    logSinceAuto: s.logSinceAuto === undefined ? base.logSinceAuto : s.logSinceAuto !== false,
    toolListShortenUnchanged:
      s.toolListShortenUnchanged === undefined
        ? base.toolListShortenUnchanged
        : s.toolListShortenUnchanged !== false,
    delegateExternalEnabled:
      s.delegateExternalEnabled === undefined
        ? base.delegateExternalEnabled
        : s.delegateExternalEnabled !== false,
    noiseFilter: s.noiseFilter === undefined ? base.noiseFilter : s.noiseFilter !== false,
    dedupResults: s.dedupResults === undefined ? base.dedupResults : s.dedupResults !== false,
    screenshotDiff: s.screenshotDiff === undefined ? base.screenshotDiff : s.screenshotDiff !== false,
    screenshotMaxWidth:
      s.screenshotMaxWidth === undefined ? base.screenshotMaxWidth : resolveScreenshotMaxWidth(s.screenshotMaxWidth),
    screenshotJpegQuality:
      s.screenshotJpegQuality === undefined
        ? base.screenshotJpegQuality
        : resolveScreenshotJpegQuality(s.screenshotJpegQuality),
    agentMaxIterations: resolveAgentMaxIterations(s.agentMaxIterations),
    agentTurnTimeoutMinutes: resolveAgentTurnTimeoutMinutes(s.agentTurnTimeoutMinutes),
    agentsGlobalFile: resolveAgentsGlobalFile(s.agentsGlobalFile),
    mcpServers,
  }
}

/** Read-modify-write on the overlay file; returns the new effective config. */
function updateSettings(mutate: (settings: UserSettings) => void): HubConfig {
  const settings = readSettings()
  mutate(settings)
  persistSettings(settings)
  persistAuth(settings.auth)
  return readConfig()
}

/**
 * Resets everything to factory defaults by deleting the user-settings overlay.
 * The next read re-seeds the overlay from mcp-servers.json.
 */
export function resetSettings(): HubConfig {
  try {
    fs.rmSync(settingsFilePath(), { force: true })
    fs.rmSync(authFilePath(), { force: true })
  } catch {
    // ignore
  }
  return readConfig()
}

/** Persists per-server tool settings (checkbox allowlist + description overrides). */
export function writeToolSettings(server: string, settings: ToolSettings | null): HubConfig {
  return updateSettings((s) => {
    const all = { ...(s.toolSettings ?? {}) }
    if (settings === null) delete all[server]
    else all[server] = settings
    s.toolSettings = all
    // Any manual change means the state no longer matches a preset exactly
    s.activePreset = "custom"
  })
}

/** Persists a server's enabled flag so it survives restarts. */
export function writeServerEnabled(server: string, enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.serverEnabled = { ...(s.serverEnabled ?? {}), [server]: enabled }
    s.activePreset = "custom"
  })
}

/** Persists the global description mode (compact/full). */
export function writeDescriptionMode(mode: DescriptionMode): HubConfig {
  return updateSettings((s) => {
    s.descriptionMode = mode
  })
}

/** Persists the global input-schema mode (compact/full). */
export function writeSchemaMode(mode: SchemaMode): HubConfig {
  return updateSettings((s) => {
    s.schemaMode = mode
  })
}

/** Persists the tool exposure mode (all tools directly vs hybrid meta-tools). */
export function writeToolExposureMode(mode: ToolExposureMode): HubConfig {
  return updateSettings((s) => {
    s.toolExposureMode = mode
  })
}

/** Persists the tool-result size cap (characters). 0 or null = unlimited. */
export function writeMaxResultChars(limit: number | null): HubConfig {
  return updateSettings((s) => {
    s.maxResultChars = limit
  })
}

/** Persists the result-cleanup flag (ANSI strip, repeat collapse, JSON minify). */
export function writeCleanResults(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.cleanResults = enabled
  })
}

/** ТЗ бенча §10 шаг 5: галочки бенча (автодоиспытание квотных пар). */
export function writeBenchSettings(bench: { benchAutoResume?: boolean }): HubConfig {
  return updateSettings((s) => {
    if (bench.benchAutoResume !== undefined) s.benchAutoResume = bench.benchAutoResume
  })
}

/** Persists cascade-search settings (semantic toggle, threshold, weights, synonyms). */
export function writeSearchSettings(search: Partial<SearchSettings>): HubConfig {
  return updateSettings((s) => {
    s.search = { ...(s.search ?? {}), ...search }
  })
}

/** Persists the delegate-pool memory guard settings (enabled/reserve/estimate). */
export function writeMemoryGuardSettings(memoryGuard: Partial<MemoryGuardSettings>): HubConfig {
  return updateSettings((s) => {
    s.memoryGuard = { ...(s.memoryGuard ?? {}), ...memoryGuard }
  })
}

/** Persists the hybrid code-index settings (ТЗ «Hub Web/Node Code Index»). */
export function writeCodeIndexSettings(codeIndex: Partial<CodeIndexSettings>): HubConfig {
  return updateSettings((s) => {
    s.codeIndex = { ...(s.codeIndex ?? {}), ...codeIndex }
  })
}

export function writeLoggingSettings(logging: { enabled: boolean; level: import("./types").LogLevel }): HubConfig {
  return updateSettings((settings) => { settings.logging = logging })
}

/** Persists the lazy-start flag (spawn servers on first tool call). */
export function writeLazyStart(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.lazyStart = enabled
  })
}

/** Persists the idle-shutdown timeout for lazy servers (minutes). 0/null = off. */
export function writeIdleShutdownMinutes(minutes: number | null): HubConfig {
  return updateSettings((s) => {
    s.idleShutdownMinutes = minutes === null ? null : resolveIdleShutdownMinutes(minutes)
  })
}

/** Persists the Coding Agent per-turn iteration limit (null = factory default). */
export function writeAgentMaxIterations(limit: number | null): HubConfig {
  return updateSettings((s) => {
    s.agentMaxIterations = limit
  })
}

/** Persists the list-collapse row cap (schema + first N + read_more). 0/null = off. */
export function writeListMaxRows(limit: number | null): HubConfig {
  return updateSettings((s) => {
    s.listMaxRows = limit === null ? null : resolveListMaxRows(limit)
  })
}

/** Persists the auto since-filter flag (only new log entries on repeat calls). */
export function writeLogSinceAuto(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.logSinceAuto = enabled
  })
}

/** Persists the tools/list shorten-on-unchanged flag (skip long descriptions on repeat). */
export function writeToolListShortenUnchanged(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.toolListShortenUnchanged = enabled
  })
}

/** Persists the "LLM workers available to external connections" flag (hub__delegate/hub__task_status on /api/mcp). */
export function writeDelegateExternalEnabled(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.delegateExternalEnabled = enabled
  })
}

/** Persists the console/network noise-filter flag. */
export function writeNoiseFilter(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.noiseFilter = enabled
  })
}

/** Persists the text observation dedup/diff flag. */
export function writeDedupResults(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.dedupResults = enabled
  })
}

/** Persists enabled ТЗ(13) experiment techniques (validated by the caller). */
export function writeExperiments(names: string[]): HubConfig {
  return updateSettings((s) => {
    s.experiments = [...names]
    // ARCH7 7.1: явный выбор после заморозки — список уважается целиком.
    s.experimentsRevision = EXPERIMENTS_REVISION
  })
}

/** Persists the screenshot-diff flag (unchanged marker / crop of changed region). */
export function writeScreenshotDiff(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.screenshotDiff = enabled
  })
}

/** Persists the screenshot downscale max width. 0/null = no downscale. */
export function writeScreenshotMaxWidth(width: number | null): HubConfig {
  return updateSettings((s) => {
    s.screenshotMaxWidth = width === null ? null : resolveScreenshotMaxWidth(width)
  })
}

/** Persists the screenshot jpeg quality (30–95). */
export function writeScreenshotJpegQuality(quality: number): HubConfig {
  return updateSettings((s) => {
    s.screenshotJpegQuality = resolveScreenshotJpegQuality(quality)
  })
}

/** Persists the short-server-aliases flag (fs__, cdt__, …). */
export function writeServerAliases(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.serverAliases = enabled
  })
}

/** Пишет только маркер активного пресета (напр., сброс после удаления пресета, ТЗ п.1.2a). */
export function writeActivePreset(presetId: string | null): HubConfig {
  return updateSettings((s) => {
    s.activePreset = presetId
  })
}

/** Atomically applies a preset: server enable flags + tool settings + description mode. */
export function writePreset(
  presetId: string,
  serverEnabled: Record<string, boolean>,
  toolSettings: Record<string, ToolSettings>,
  descriptionMode: DescriptionMode,
): HubConfig {
  return updateSettings((s) => {
    s.serverEnabled = { ...(s.serverEnabled ?? {}), ...serverEnabled }
    s.toolSettings = toolSettings
    s.descriptionMode = descriptionMode
    s.activePreset = presetId
  })
}

export function writeAllowedDirectories(dirs: string[]): HubConfig {
  return updateSettings((s) => {
    s.allowedDirectories = dirs
  })
}

/** Applies to LLM provider API and server-side account authorization immediately. */
export function writeLlmProxy(proxy: LlmProxySettings): HubConfig {
  return updateSettings((s) => {
    s.llmProxy = proxy
  })
}

export function writePlaywrightPanel(settings: PlaywrightPanelSettings): HubConfig {
  return updateSettings((s) => { s.playwrightPanel = settings })
}

/**
 * Галочка «применять список разрешённых директорий».
 *
 * Снятая галочка открывает файловым инструментам все диски, а браузерам — любой
 * file://-адрес. Сам список, как и у сайтов, НЕ стирается и снова начинает
 * действовать при возврате галочки.
 */
export function writeDirsEnforced(enforced: boolean): HubConfig {
  return updateSettings((s) => {
    s.dirsEnforced = enforced
  })
}

/**
 * Галочка «Доступ к консоли».
 *
 * В отличие от списков директорий и сайтов, здесь нечего сохранять между
 * переключениями: флаг сам является всем состоянием. Снятая галочка означает
 * полное отсутствие доступа к оболочке, а не ослабленную проверку.
 */
export function writeBashEnabled(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.bashEnabled = enabled
  })
}

/**
 * ТЗ-5 (S5-hard): галочка «Файрвол прямых чтений оркестратора».
 *
 * Флаг действует на СЛЕДУЮЩИЙ ход агента (читается на старте loop) и не
 * требует перезапуска серверов: проверка живёт в цикле хода, а не в
 * процессах MCP. Явный false возвращает мягкое напоминание в <state>.
 */
export function writeRouterReadFirewall(enabled: boolean): HubConfig {
  return updateSettings((s) => {
    s.routerReadFirewall = enabled
  })
}

/**
 * ТЗ-5 (c12): пороги бюджета ПРЯМОГО взаимодействия оркестратора ROUTER —
 * токены сырых результатов и счёт вызовов за ход (чтения + консоль).
 * Числовые настройки: дефолты и обоснование — agent/classify.ts.
 */
export function writeRouterDirectBudget(tokens: number, calls: number): HubConfig {
  return updateSettings((s) => {
    s.routerDirectBudgetTokens = tokens
    s.routerDirectBudgetCalls = calls
  })
}

/**
 * ТЗ-5 (c12): итерация «марафонского» напоминания о достаточности
 * (дисциплина хвостов G4). 0 — выключить.
 */
export function writeMarathonHintIterations(value: number): HubConfig {
  return updateSettings((s) => {
    s.marathonHintIterations = value
  })
}

/** ТЗ-5 (c13, новации 2/3): тумблеры микро-проверки синтаксиса после правки
 *  и целевого кредита чтения изменённого файла в ROUTER. */
export function writePostPatchToggles(postPatchCheck: boolean, patchReadCredit: boolean): HubConfig {
  return updateSettings((s) => {
    s.postPatchCheck = postPatchCheck
    s.patchReadCredit = patchReadCredit
  })
}

export function writeAllowedOrigins(origins: string[]): HubConfig {
  return updateSettings((s) => {
    s.allowedOrigins = origins
  })
}

/**
 * Галочка «применять список разрешённых сайтов».
 *
 * Сам список при снятии галочки НЕ стирается: его записи остаются в настройках и
 * снова начинают действовать, когда галочку вернут. Иначе выключение проверки
 * означало бы потерю набранного вручную списка.
 */
export function writeOriginsEnforced(enforced: boolean): HubConfig {
  return updateSettings((s) => {
    s.originsEnforced = enforced
  })
}

/**
 * Enables/disables Bearer-token auth on the hub endpoint.
 * Generates a token on first enable (or when regenerate=true).
 */
export function writeAuth(enabled: boolean, regenerate = false): HubConfig {
  return updateSettings((s) => {
    const current: AuthConfig = migrateAuthConfig(s.auth)
    const needsToken = enabled && (!current.token || regenerate)
    // Слот основного токена — прежний единственный токен (профиль trusted).
    s.auth = needsToken ? withPrimaryToken({ ...current, enabled }, regenerate) : { ...current, enabled }
  })
}

/**
 * ARCH7 §2.3 (этап 7.4): изменение списка токенов внешних клиентов
 * (создание — guarded по умолчанию, правка профиля/ограничений, удаление).
 * Основной токен (legacy) удаляется только вместе с выключением авторизации.
 */
export function writeExternalTokens(mutate: (tokens: ExternalTokenConfig[]) => ExternalTokenConfig[]): HubConfig {
  return updateSettings((s) => {
    const current = migrateAuthConfig(s.auth)
    s.auth = migrateAuthConfig({ ...current, tokens: mutate([...(current.tokens ?? [])]) })
  })
}

/** Флаги, значение которых — путь к локальному исполняемому файлу (Д64). */
const EXECUTABLE_PATH_FLAGS = ["--executablePath", "--browser-binary", "--chrome-path"]

/**
 * Убирает флаг пути к бинарю, если такого файла на этой машине нет.
 *
 * Экспортируется ради теста: поведение на Windows иначе не проверить с Linux-агента.
 */
export function dropMissingExecutablePath(args: string[] | undefined): string[] | undefined {
  if (!args) return args
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    const isFlag = EXECUTABLE_PATH_FLAGS.includes(flag)
    // Форма "--executablePath=/path" — значение в том же аргументе.
    const inlineFlag = EXECUTABLE_PATH_FLAGS.find((f) => flag.startsWith(`${f}=`))
    if (inlineFlag) {
      if (!fs.existsSync(flag.slice(inlineFlag.length + 1))) continue
      out.push(flag)
      continue
    }
    if (isFlag && i + 1 < args.length) {
      const value = args[i + 1]
      if (!fs.existsSync(value)) {
        i++ // пропускаем и сам флаг, и его значение: флаг без значения съел бы следующий аргумент
        continue
      }
    }
    out.push(flag)
  }
  return out
}

/**
 * Substitutes placeholders in args and env of a server config:
 * - {{ALLOWED_DIRS}} — comma-separated list of allowed directories
 * - {{ALLOWED_DIR_0}}, {{ALLOWED_DIR_1}}, ... — a single directory by index
 * - {{ALLOWED_DIRS_ARGS}} (args only) — expands into one argument per directory
 * - {{ALLOWED_URL_PATTERNS_ARGS}} (args only) — repeated --allowedUrlPattern for
 *   chrome-devtools-mcp: сетевой фильтр браузера по разрешённым директориям и сайтам
 * - {{PLAYWRIGHT_ALLOWED_ORIGINS_ARGS}} (args only) — --allowed-origins для playwright
 *
 * Пустой список сайтов НЕ означает «не передавать флаг»: замер показал, что без
 * флага playwright пропускает любой внешний адрес (http://google.com/ проходит).
 * Поэтому при пустом списке подставляется `--blocked-origins *`, который блокирует
 * всё — это соответствует правилу findDisallowedOrigin «пусто = запрещено всё».
 *
 * originsEnforced=false (галочка сайтов снята) отключает ТОЛЬКО правила по сайтам:
 * chrome-devtools получает подстановки по схеме вместо списка, playwright — вообще
 * никаких флагов (его штатное поведение без них — «разрешить всё»). Диск при этом
 * НЕ открывается: замер показал, что подстановка по схеме http/https не совпадает
 * с адресом file:///etc/passwd.
 *
 * dirsEnforced=false (галочка директорий снята) отвечает за противоположную часть:
 * браузерам разрешается любой file://-адрес. chrome-devtools получает подстановку
 * file://*, а playwright — флаг --allow-unrestricted-file-access, потому что по
 * умолчанию он запрещает навигацию на file:// сам (сказано в его --help).
 * Сняты обе галочки — фильтр по сайтам не передаётся, а диск открыт целиком.
 *
 * Сам образец подстановки записан в path-guard, а не здесь: внутри блочного
 * комментария он содержит последовательность, закрывающую комментарий досрочно.
 */
export function resolveServerConfig(
  config: ServerConfig,
  allowedDirectories: string[],
  allowedOrigins: string[] = [],
  originsEnforced = true,
  dirsEnforced = true,
): ServerConfig {
  const substitute = (value: string): string => {
    let result = value.replaceAll("{{ALLOWED_DIRS}}", allowedDirectories.join(","))
    allowedDirectories.forEach((dir, i) => {
      result = result.replaceAll(`{{ALLOWED_DIR_${i}}}`, dir)
    })
    return result
  }

  // chrome-devtools-mcp принимает --allowedUrlPattern как массив, то есть флаг
  // повторяется для каждого паттерна.
  const urlPatternArgs = buildAllowedUrlPatterns(
    allowedDirectories,
    allowedOrigins,
    originsEnforced,
    dirsEnforced,
  ).flatMap((p) => ["--allowedUrlPattern", p])

  // playwright ждёт origin'ы через ";" одним значением. file:// сюда не попадает:
  // у file-адресов нет origin'а, поэтому доступом к диску управляет отдельный флаг
  // --allow-unrestricted-file-access (см. ниже), а не список сайтов.
  //
  // Пустой список -> `--blocked-origins *`: без флагов playwright пропускает всё,
  // а «пусто» в хабе означает «запрещено всё». Проверено запуском: с этим флагом
  // и example.com, и google.com блокируются.
  const playwrightOriginArgs = !originsEnforced
    ? []
    : allowedOrigins.length > 0
      ? ["--allowed-origins", allowedOrigins.join(";")]
      : ["--blocked-origins", "*"]

  // Доступ к диску у playwright отдельный от сайтов. Его `--help` говорит прямо:
  // «By default access to file system is [limited to workspace roots] only, and
  // navigation to file:// URLs is blocked». Штатной подстановки по путям у него нет:
  // либо разрешены только рабочие корни, либо (с этим флагом) любой file://-адрес.
  // Поэтому галочка директорий здесь работает как переключатель: стоит — оставляем
  // штатный запрет, снята — передаём флаг и открываем любой file://.
  const playwrightFileAccessArgs = dirsEnforced ? [] : ["--allow-unrestricted-file-access"]

  const expansions: Record<string, string[]> = {
    "{{ALLOWED_DIRS_ARGS}}": allowedDirectories,
    "{{ALLOWED_URL_PATTERNS_ARGS}}": urlPatternArgs,
    "{{PLAYWRIGHT_ALLOWED_ORIGINS_ARGS}}": [...playwrightOriginArgs, ...playwrightFileAccessArgs],
  }

  const substituted = config.args?.flatMap((arg) =>
    arg in expansions ? expansions[arg] : [substitute(arg)],
  )

  // Д64: путь к бинарю браузера привязан к конкретной машине. В конфиге он записан
  // для этой Linux-песочницы (/vercel/share/chrome/...), и на Windows или macOS такого
  // файла нет — сервер падал бы с «executable not found». Если файл отсутствует,
  // выбрасываем флаг вместе со значением: chrome-devtools-mcp тогда сам находит
  // установленный Chrome. Это же спасает любого, кто склонирует репозиторий.
  const args = dropMissingExecutablePath(substituted)

  return {
    ...config,
    args,
    env: config.env
      ? Object.fromEntries(Object.entries(config.env).map(([k, v]) => [k, substitute(v)]))
      : undefined,
  }
}

/** ARCH6 §4.5: заводские значения конфигурации (только чтение) — дефолты снимков настроек агента. */
export function hubBuiltinDefaults(): Readonly<HubConfig> {
  return builtinDefaults()
}
