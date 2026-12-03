import type { ObservationToolPatterns } from "./tool-classes"
import type { TokenEconomySettings } from "./agent/token-economy-settings"
import type { PlaywrightPanelSettings } from "./defaults/playwright-panel"

export type { ObservationToolPatterns }

export type ServerStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error"
  /**
   * Circuit breaker разомкнут (ТЗ п.2): сервер упал N раз подряд без
   * стабилизации — авто-рестарт остановлен, чтобы health-check не спавнил
   * процесс (npx) бесконечно. Восстанавливается только ручным «Переподключить».
   */
  | "degraded"
  | "disabled"

/**
 * Тип источника инструментов (ТЗ «Источники инструментов»). MCP — лишь один
 * из типов: stdio (локальный процесс), http/sse (удалённый MCP), cli
 * (декларативная обёртка над системной командой), plugin (JS-модуль в
 * процессе хаба).
 */
export type TransportKind = "stdio" | "http" | "sse" | "cli" | "plugin"

/** Откуда определён сервер: заводской mcp-servers.json или пользовательский user-servers.json. */
export type ServerSource = "factory" | "user"

/** Схема одного параметра cli-инструмента (ТЗ п.1.1a). */
export interface CliParamSpec {
  type: "string" | "number" | "boolean"
  description?: string
  default?: string | number | boolean
  min?: number
  max?: number
  /** Регулярное выражение, которому обязано соответствовать строковое значение. */
  pattern?: string
  enum?: Array<string | number>
  /** true = параметр обязателен (нет default — модель обязана передать). */
  required?: boolean
}

/** Декларативное описание одного cli-инструмента: команда + args с {плейсхолдерами}. */
export interface CliToolConfig {
  name: string
  description?: string
  command: string
  args?: string[]
  params?: Record<string, CliParamSpec>
  /** Рабочая директория; поддерживает {projectDir} и {hubDir}. */
  cwd?: string
  /** Таймаут запуска (мс), по умолчанию 10 000 — по истечении дерево процессов убивается. */
  timeoutMs?: number
  /** Обрезка stdout+stderr (символы), по умолчанию 20 000. */
  maxOutputChars?: number
}

export interface ServerConfig {
  /** Derived from the global setting; never changes the saved launch command. */
  tokenEconomy?: TokenEconomySettings
  playwrightPanel?: PlaywrightPanelSettings
  command: string
  args?: string[]
  env?: Record<string, string>
  enabled?: boolean
  /** Тип источника. Отсутствие поля = stdio (обратная совместимость с заводским форматом). */
  transport?: TransportKind
  /** Рабочая директория процесса (stdio). null/отсутствует = cwd хаба. */
  cwd?: string | null
  /** URL удалённого MCP (transport http/sse). */
  url?: string
  /** Заголовки удалённого MCP; значения поддерживают ${env:X}. */
  headers?: Record<string, string>
  /** Набор инструментов cli-источника (transport cli). */
  tools?: CliToolConfig[]
  /** Путь к папке плагина в .mcp-hub/plugins/ (transport plugin). */
  pluginPath?: string
  /** Ключи env, введённые как секреты: в GET /servers маскируются (ТЗ п.4.7). */
  secretEnvKeys?: string[]
  /** Ключи headers, введённые как секреты. */
  secretHeaderKeys?: string[]
  /**
   * Per-server лимит размера результата (символы), ТЗ п.1. Переопределяет
   * глобальный maxResultChars и курируемые дефолты для ВСЕХ инструментов этого
   * сервера. Профили filesystem (крупные файлы) и браузера (шумные логи)
   * сильно отличаются. 0/null = без лимита. Per-tool override всё равно главнее.
   */
  maxResultChars?: number | null
  /**
   * Per-server таймаут вызова инструмента (мс), ТЗ п.1. Переопределяет
   * глобальный CALL_TIMEOUT_MS. Браузерным операциям нужно больше времени,
   * файловым — меньше. 0/отсутствует = глобальный дефолт.
   */
  callTimeoutMs?: number
}

/**
 * ARCH7 §2.3 (этап 7.4): профиль доступа внешнего клиента /api/mcp.
 * trusted — клиент со своим подтверждением человеком (хаб не спрашивает,
 * экономия, зависящая от контекста клиента, выключена); guarded — автоматический
 * агент без человека (правила ask → MRTR или очередь одобрения в UI хаба);
 * read-only — только инструменты чтения (ось access = plan).
 */
export type ExternalAccessProfile = "trusted" | "guarded" | "read-only"

/** Токен внешнего клиента (список вместо одного Bearer, ARCH7 §2.3). */
export interface ExternalTokenConfig {
  /** Стабильный идентификатор (журнал, ключ сессии); не секрет. */
  id: string
  label: string
  /** Секрет Bearer. */
  token: string
  profile: ExternalAccessProfile
  /**
   * Экономия, зависящая от контекста клиента (маркер «результат не изменился»,
   * diff наблюдений, неизменный/обрезанный скриншот, неявный since логов).
   * Для trusted всегда выключена; для guarded/read-only — по этому флагу.
   */
  economy?: boolean
  /** Разрешённые проекты (id проекта Coding Agent); пусто — все. */
  projects?: string[]
  /** Разрешённые серверы (префиксы); пусто — все. */
  servers?: string[]
  createdAt?: number
}

export interface AuthConfig {
  enabled: boolean
  /** Основной секрет (слот прежнего единственного токена) — для совместимости с прежними клиентами и UI. */
  token: string | null
  /** ARCH7 §2.3: список токенов с профилями; при миграции прежний токен → trusted. */
  tokens?: ExternalTokenConfig[]
}

/** Only requests to LLM provider APIs use this proxy; MCP and browser traffic do not. */
export interface LlmProxySettings {
  enabled: boolean
  /** Absent in older configurations: use the saved manual URL. */
  useSystemProxy?: boolean
  url: string
  bypassLocalhost: boolean
}

/** Per-server tool overrides, persisted in mcp-servers.json */
export interface ToolSettings {
  /** Allowlist: when it's an array, ONLY these tools are exposed. null/absent = all. */
  enabledTools?: string[] | null
  /** Blocklist: applied when enabledTools is not an array. */
  disabledTools?: string[]
  /** Per-tool description overrides (what the model sees in context). */
  descriptions?: Record<string, string>
  /**
   * Per-tool result-size limits (characters). Overrides both the global
   * maxResultChars and the curated defaults. null = explicitly unlimited.
   */
  resultLimits?: Record<string, number | null>
}

/**
 * Оверрайд одного инструмента (ТЗ п.1.2, файл .mcp-hub/tool-overrides.json).
 * Действует на все типы источников и сильнее enabledTools/disabledTools.
 */
export interface ToolOverride {
  /** Текст, который уходит модели ВМЕСТО оригинала (до compact-режима). */
  description?: string
  /** true = инструмент вообще не отдаётся модели. */
  hidden?: boolean
  /** sha1 оригинального описания на момент правки — детекция дрейфа. */
  originalHash?: string
  /** Снимок оригинала на момент правки — для диффа «показать что изменилось». */
  originalSnapshot?: string
  updatedAt?: number
}

/** Лейбл памяти источника (ТЗ п.1.3/2.4). */
export type MemoryLabel = "light" | "medium" | "heavy" | "remote" | "unknown"

/** Запись метрик одного сервера в .mcp-hub/server-metrics.json. */
export interface ServerMetricsEntry {
  /** Последний успешный замер (максимум по сэмплам), байты. */
  memoryBytes?: number
  memoryLabel: MemoryLabel
  measuredAt?: number
  /** Замеры на 10-й и 60-й секунде. */
  samples?: number[]
  /** Время от старта до ответа tools/list, мс. */
  startupMs?: number
  toolCount?: number
  /** Подряд неудачных замеров памяти. */
  failCount?: number
  /** Причина последнего сбоя замера (для UI «замер не удаётся»). */
  lastError?: string
  /** Метрики cli-источника: вместо памяти — время выполнения. */
  avgRunMs?: number
  lastRunMs?: number
  runCount?: number
  failRunCount?: number
}

export type DescriptionMode = "compact" | "full"

/**
 * Настройки каскадного поиска тулов (search_tools):
 * L0 точное имя → L1 BM25+синонимы → L2 семантика (Model2Vec).
 */
export interface SearchSettings {
  /** false = работают только уровни 0–1 (мягкая деградация). */
  semanticEnabled: boolean
  /**
   * Оставлять веса модели (~507 МБ, включая model.onnx) в `.cache/transformers`
   * после выключения семантики. По умолчанию false: выключенная функция не
   * должна занимать полгигабайта на диске. При true повторное включение
   * стартует за ~1,3 с с диска вместо повторной скачки из сети.
   */
  semanticKeepModelOnDisk: boolean
  /** Порог уверенности BM25 [0..1]: топ-скор выше — каскад останавливается на L1. */
  lexicalConfidenceThreshold: number
  /** Веса гибридного скора L2: score = lexical*bm25_norm + vector*cosine. */
  hybridWeights: { lexical: number; vector: number }
  /** Пользовательские группы синонимов поверх встроенного словаря. */
  synonyms?: string[][]
}

/**
 * ТЗ «Гибридный мульти-языковой кодовый индекс»: настройки встроенного ядра
 * (JS/Node/TS/HTML/CSS + композитные однофайловые документы) со сквозной
 * интеграцией в кэш, экономию и контекст. Всё ВКЛЮЧЕНО по умолчанию —
 * выключается галочкой в разделе «Поведение агента».
 */
export interface CodeIndexSettings {
  /** Главный выключатель индекса и его 4 нативных инструментов. default: true. */
  enabled: boolean
  /** Порог строк для авто-оглавления на read_file (0 = отключить перехват). default: 250. */
  skeletonReadThresholdLines: number
  /** Не спавнить внешние codebase-memory-mcp/serena на чистом Web/Node-проекте. default: true. */
  hybridLazyExternalMcp: boolean
  /** Файлы крупнее не индексируются. default: 2 МБ. */
  maxFileBytes: number
}

/** Дефолты индекса (клиентско-безопасные: без node:fs). */
export const DEFAULT_CODE_INDEX_SETTINGS: CodeIndexSettings = {
  enabled: true,
  skeletonReadThresholdLines: 250,
  hybridLazyExternalMcp: true,
  maxFileBytes: 2 * 1024 * 1024,
}

/**
 * Гейт по ОЗУ на входе в пул задач делегирования: новая задача не принимается,
 * если после её запуска не осталось бы запаса. Задачи живут в одном процессе, и
 * «подвинуть» уже принятую нельзя — при нехватке памяти OOM-killer унёс бы весь
 * пул. Поэтому отказ выдаётся на входе, сразу и с причиной.
 */
export interface MemoryGuardSettings {
  /** false = гейт выключен целиком (задачи принимаются без проверки памяти). */
  enabled: boolean
  /**
   * Неприкосновенный пол свободной ОЗУ (МБ): столько должно остаться ПОСЛЕ
   * оценки новой задачи. Это и есть запас для уже принятых задач.
   *
   * Абсолютное значение, а не процент: OOM-killer срабатывает от абсолютной
   * нехватки, поэтому 15 % от 64 ГБ резервировали бы 9 ГБ впустую, а 15 % от
   * 2 ГБ (300 МБ) — уже поздно.
   */
  reserveMb: number
  /**
   * Оценка расхода для класса задач, по которому ещё нет solo-замеров (МБ).
   * Замер задачи возможен только когда она единственная активная, поэтому по
   * новому классу инструментов статистики может не быть вовсе.
   */
  taskEstimateMb: number
}

/**
 * Дефолты гейта по ОЗУ. Гейт включён сразу: смысл его в защите от OOM, а OOM
 * убивает процесс вместе со ВСЕМ пулом задач — просить включить защиту вручную
 * поздно уже после первого падения.
 *
 * 400 МБ резерва — чтобы хабу осталось на его собственные нужды (MCP-серверы,
 * индекс поиска, буферы ответов) поверх оценки самой задачи.
 * 256 МБ на незамеренный класс задач — консервативно: лучше отказать с внятной
 * причиной, чем принять и уронить пул.
 *
 * ЖИВЁТ В types.ts, А НЕ В config.ts, СПЕЦИАЛЬНО. Дашборд показывает эти числа до
 * прихода первого снапшота, а config.ts тянет node:fs и в клиентский бандл не
 * годится. Прежде фолбэк был вписан в дашборд руками и разошёлся с настоящим
 * дефолтом (512 против 400): UI обещал резерв, которого сервер не применял.
 */
export const DEFAULT_MEMORY_GUARD_SETTINGS: MemoryGuardSettings = {
  enabled: true,
  reserveMb: 400,
  taskEstimateMb: 256,
}

/**
 * full = original schema; compact = examples/verbose param docs stripped;
 * minimal = compact + only required params kept (optional ones discoverable via
 * search_tools detail-режим) — самая агрессивная экономия для хабов с 50+ tools.
 */
export type SchemaMode = "compact" | "full" | "minimal"

/**
 * all = every enabled tool is listed in tools/list with its full schema.
 * hybrid = only a small "hot core" is listed directly + search_tools/call_tool
 * meta-tools for lazy discovery of the rest (big token savings on every turn).
 */
export type ToolExposureMode = "all" | "hybrid"

/**
 * User-settings overlay persisted OUTSIDE the project (~/.mcp-hub/settings.json)
 * so it survives hub restarts and code updates. Every field overrides the
 * corresponding factory default from mcp-servers.json.
 */
export interface UserSettings {
  logging?: { enabled: boolean; level: LogLevel }
  /** Общий текст системного промпта Coding Agent; отсутствие = встроенный текст. */
  agentSystemPrompt?: string | null
  tokenEconomy?: TokenEconomySettings
  playwrightPanel?: PlaywrightPanelSettings
  llmProxy?: LlmProxySettings
  allowedDirectories?: string[]
  /** false = список директорий НЕ применяется: доступны все диски, браузерам — любой file://. */
  dirsEnforced?: boolean
  /** Разрешённые сайты (origin'ы) для браузерных/сетевых тулов. Пусто = все http(s) запрещены. */
  allowedOrigins?: string[]
  /** false = список НЕ применяется, разрешены любые сайты (галочка в UI снята). */
  originsEnforced?: boolean
  /**
   * Доступ к консоли (встроенный run_command). ВЫКЛЮЧЕН по умолчанию: отсутствие
   * поля трактуется как false, поэтому обновление хаба не открывает оболочку молча.
   */
  bashEnabled?: boolean
  /**
   * ТЗ-5 (S5-hard, решение владельца 17.11.2026): жёсткий файрвол прямых
   * чтений оркестратора в режиме «Роутер». После порога прямого взаимодействия
   * хода (ROUTER_DIRECT_BUDGET_TOKENS токенов или ROUTER_DIRECT_BUDGET_CALLS
   * прямых вызовов — с c12 считаются read-ONLY И консоль) дальнейшие прямые
   * вызовы отклоняются с указанием использовать delegate_explore / hub__delegate.
   * ВКЛЮЧЁН по умолчанию: отсутствие поля = true (явное false возвращает мягкое
   * напоминание). Действует только при poolMode="router" и живых инструментах
   * делегирования; если последний вызов делегирования упал — файрвол
   * открывается (fail-open).
   */
  routerReadFirewall?: boolean
  /**
   * ТЗ-5 (c12): бюджет ПРЯМОГО взаимодействия оркестратора ROUTER за ход —
   * токены сырых результатов read-only вызовов и консоли (run_command).
   * До порога — свободно, после — файрвол (routerReadFirewall). Дефолт
   * 12000 — обоснование в classify.ts (≈6% окна 200k, ~2/3 капа чтения
   * файла в economy; у Anthropic делегированием управляют токен-бюджеты).
   */
  routerDirectBudgetTokens?: number
  /** ТЗ-5 (c12): счётная граница того же бюджета (анти-«много мелких чтений»). Дефолт 8. */
  routerDirectBudgetCalls?: number
  /**
   * ТЗ-5 (c12): итерация хода, с которой появляется «марафонское» напоминание
   * о достаточности (дисциплина хвостов G4; медиана успешных ходов ~14
   * итераций, хвосты 25–37). 0 — выключить. Дефолт 20.
   */
  marathonHintIterations?: number
  /** ТЗ-5 (c13, новация 2): микро-проверка синтаксиса после правки. ВКЛ по умолчанию. */
  postPatchCheck?: boolean
  /** ТЗ-5 (c13, новация 3): кредит узкого чтения изменённого файла после правки (ROUTER). ВКЛ по умолчанию. */
  patchReadCredit?: boolean
  auth?: AuthConfig
  descriptionMode?: DescriptionMode
  schemaMode?: SchemaMode
  toolExposureMode?: ToolExposureMode
  maxResultChars?: number | null
  /** Strip ANSI, collapse repeated lines, trim trailing whitespace, minify JSON in tool results. */
  cleanResults?: boolean
  /** Expose tools under short server aliases (fs__, cdt__, …) to save tokens on every mention. */
  serverAliases?: boolean
  /**
   * ТЗ бенча §3а: автодоиспытание пар, отложенных по квоте (quota-deferred),
   * после сброса лимита. ВЫКЛЮЧЕНО по умолчанию (отсутствие поля = false).
   */
  benchAutoResume?: boolean
  /**
   * Включённые методики экономии ТЗ(13) (bash-filter, loop-guard, …) — из
   * галочек интерфейса. Объединяются по ИЛИ с MCP_HUB_EXPERIMENT. Отсутствие
   * поля или пустой массив = все методики выключены (заводское поведение).
   */
  experiments?: string[]
  /** ARCH7 7.1: версия формата списка experiments (2 — записан после заморозки explore-scout/phase-checkpoint). */
  experimentsRevision?: number
  activePreset?: string | null
  toolSettings?: Record<string, ToolSettings>
  /** Per-server enabled overrides (keyed by server name). */
  serverEnabled?: Record<string, boolean>
  /** Настройки каскадного поиска тулов (частичный override дефолтов). */
  search?: Partial<SearchSettings>
  /** Гейт по ОЗУ для пула задач делегирования (частичный override дефолтов). */
  memoryGuard?: Partial<MemoryGuardSettings>
  /** Гибридный мульти-языковой кодовый индекс (частичный override дефолтов). */
  codeIndex?: Partial<CodeIndexSettings>
  /** Ленивый старт: подключать MCP-сервер при первом вызове его инструмента (ТЗ п.7). */
  lazyStart?: boolean
  /**
   * Idle-shutdown ленивых серверов: гасить процесс сервера после N минут без
   * вызовов его инструментов. Списки тулов остаются в кэше, поэтому видимость
   * в tools/list не страдает. 0/null = выключено. Работает только при lazyStart.
   */
  idleShutdownMinutes?: number | null
  /** Паттерны классов инструментов (dedup/console/screenshot) поверх дефолтов (ТЗ п.8). */
  observationTools?: ObservationToolPatterns
  /**
   * Максимум строк/элементов, оставляемых в результате list_*-инструмента при
   * агрессивном схлопывании (схема + первые N + read_more). 0/null = выключено.
   */
  listMaxRows?: number | null
  /**
   * Автоматический since-фильтр логов: при повторном вызове console/network-
   * инструмента отдавать только записи новее предыдущего вызова (default: on).
   */
  logSinceAuto?: boolean
  /**
   * Экономия на tools/list: если тот же клиент (сессия) уже получал список этой
   * же ревизии, отдавать сокращённую версию (без длинных описаний). Требует
   * поддержки MCP-сессий клиентом; иначе безопасно не срабатывает (default: on).
   */
  toolListShortenUnchanged?: boolean
  /**
   * Разрешить LLM-воркеров (hub__delegate/hub__task_status) для ВНЕШНИХ подключений
   * (эндпоинт /api/mcp). Выкл → инструменты делегирования исчезают из tools/list и их
   * вызов через /api/mcp блокируется; внутренний путь (агент-роутер) продолжает работать
   * (default: on).
   */
  delegateExternalEnabled?: boolean
  /** Фильтр известного шума в console/network-логах (webpack HMR, favicon 404 и т.п., default: on). */
  noiseFilter?: boolean
  /** Dedup/diff текстовых наблюдений (snapshot/console/network): повтор → маркер, изменение → diff (default: on). */
  dedupResults?: boolean
  /** Diff скриншотов: повторный кадр → маркер «без изменений» или crop изменившейся области (default: on). */
  screenshotDiff?: boolean
  /** Максимальная ширина полного скриншота перед отправкой агенту (даунскейл). 0/null = без уменьшения. */
  screenshotMaxWidth?: number | null
  /** Качество jpeg при перекодировании полного скриншота (30–95, default: 70). */
  screenshotJpegQuality?: number
  /**
   * Предел итераций цикла Coding Agent за один ход (плитка «Настройки»).
   * null/отсутствие = заводской дефолт; проектный maxIterations сильнее.
   */
  agentMaxIterations?: number | null
  /**
   * Ревью c4 (P1, «предел хода»): лимит длительности хода Coding Agent
   * в МИНУТАХ. Время работы инструментов не считается (см. loop()).
   * null/отсутствие = 15 минут (прежнее поведение).
   */
  agentTurnTimeoutMinutes?: number | null
  /**
   * Ревью c4 (P0-2): путь к глобальному файлу инструкций агента (аналог
   * $CODEX_HOME/AGENTS.md у Codex) — персональные правила владельца хаба,
   * попадают в системный промпт ПЕРЕД инструкциями репозитория.
   * null/пусто = файла нет. По пути от корня ФС больше ничего не собирается.
   */
  agentsGlobalFile?: string | null
}

export interface HubConfig {
  tokenEconomy?: TokenEconomySettings
  /** Включённые методики ТЗ(13) (объединение env и настроек; для чтения UI). */
  experiments?: string[]
  playwrightPanel?: PlaywrightPanelSettings
  llmProxy: LlmProxySettings
  allowedDirectories: string[]
  /** false = список директорий НЕ применяется: доступны все диски, браузерам — любой file://. */
  dirsEnforced?: boolean
  /** Разрешённые сайты (origin'ы) для браузерных/сетевых тулов. Пусто = все http(s) запрещены. */
  allowedOrigins?: string[]
  /** false = список НЕ применяется, разрешены любые сайты (галочка в UI снята). */
  originsEnforced?: boolean
  /** true = встроенный run_command публикуется и работает. По умолчанию false. */
  bashEnabled?: boolean
  /**
   * ТЗ-5 (S5-hard): жёсткий файрвол прямых чтений оркестратора ROUTER.
   * ВКЛЮЧЁН по умолчанию (отсутствие поля = true — решение владельца от
   * 17.11.2026). Отключение возвращает мягкое напоминание в <state>.
   * С c12 покрывает и консоль (run_command) — см. routerDirectBudgetTokens.
   */
  routerReadFirewall?: boolean
  /** ТЗ-5 (c12): токенный бюджет прямого взаимодействия оркестратора (чтения + консоль). Дефолт 12000. */
  routerDirectBudgetTokens?: number
  /** ТЗ-5 (c12): счётная граница того же бюджета. Дефолт 8. */
  routerDirectBudgetCalls?: number
  /** ТЗ-5 (c12): итерация «марафонского» напоминания о достаточности (0 = выкл). Дефолт 20. */
  marathonHintIterations?: number
  /** ТЗ-5 (c13, новация 2): микро-проверка синтаксиса после правки (node --check/сканер скобок прямо в ответе инструмента). ВКЛ по умолчанию. */
  postPatchCheck?: boolean
  /** ТЗ-5 (c13, новация 3): целевой кредит узкого чтения (≤ 80 строк) изменённого файла после успешной правки в ROUTER. ВКЛ по умолчанию. */
  patchReadCredit?: boolean
  auth?: AuthConfig
  /** compact = one-line keyword descriptions (saves tokens), full = original */
  descriptionMode?: DescriptionMode
  /** compact = strip examples/$schema/verbose param descriptions from input schemas */
  schemaMode?: SchemaMode
  /** all = full tools/list, hybrid = hot core + search_tools/call_tool meta-tools */
  toolExposureMode?: ToolExposureMode
  /** Max characters of text returned per tool call (0/null = unlimited). Protects context from huge outputs. */
  maxResultChars?: number | null
  /** Strip ANSI, collapse repeated lines, trim trailing whitespace, minify JSON in tool results (default: on). */
  cleanResults?: boolean
  /** Expose tools under short server aliases (fs__, cdt__, …) to shorten every tool mention (default: on). */
  serverAliases?: boolean
  /** Active preset id ("optimal" | "minimal" | "ui-debug" | "large-project" | "custom") */
  activePreset?: string | null
  toolSettings?: Record<string, ToolSettings>
  /** Настройки каскадного поиска тулов (L0 exact → L1 BM25 → L2 семантика). */
  search?: SearchSettings
  /** Гейт по ОЗУ для пула задач делегирования. */
  memoryGuard?: MemoryGuardSettings
  /** Гибридный мульти-языковой кодовый индекс (JS/Node/TS/HTML/CSS). */
  codeIndex?: CodeIndexSettings
  /** Ленивый старт серверов: спавн при первом вызове инструмента (ТЗ п.7, default: off). */
  lazyStart?: boolean
  /** Idle-shutdown ленивых серверов: гасить процесс после N минут без вызовов. 0/null = выкл. */
  idleShutdownMinutes?: number | null
  /** Паттерны классов инструментов для dedup/diff/фильтров (ТЗ п.8). Пусто = дефолты. */
  observationTools?: ObservationToolPatterns
  /** Максимум строк/элементов в схлопнутом списке (схема + первые N + read_more). 0/null = выкл. */
  listMaxRows?: number | null
  /** Авто-since-фильтр логов: только записи новее предыдущего вызова того же инструмента (default: on). */
  logSinceAuto?: boolean
  /** Экономия на tools/list: сокращать описания при повторном запросе неизменной ревизии той же сессией (default: on). */
  toolListShortenUnchanged?: boolean
  /** Разрешить LLM-воркеров (hub__delegate/hub__task_status) для внешних подключений /api/mcp (default: on). */
  delegateExternalEnabled?: boolean
  /** Фильтр известного шума в console/network-логах (default: on). */
  noiseFilter?: boolean
  /** Dedup/diff текстовых наблюдений: повтор → маркер, изменение → diff (default: on). */
  dedupResults?: boolean
  /** Diff скриншотов: маркер «без изменений» / crop изменившейся области (default: on). */
  screenshotDiff?: boolean
  /** Максимальная ширина полного скриншота (даунскейл). 0/null = без уменьшения. */
  screenshotMaxWidth?: number | null
  /** Качество jpeg при перекодировании полного скриншота (30–95, default: 70). */
  screenshotJpegQuality?: number
  /** Предел итераций цикла Coding Agent за ход (null/мусор в overlay = заводской дефолт). */
  agentMaxIterations?: number
  /** Лимит длительности хода Coding Agent в минутах (ревью c4; время инструментов не считается); default 15. */
  agentTurnTimeoutMinutes?: number
  /** Глобальный файл инструкций агента (ревью c4, P0-2) или null. */
  agentsGlobalFile?: string | null
  mcpServers: Record<string, ServerConfig>
}

export interface ToolInfo {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

export interface ServerState {
  name: string
  status: ServerStatus
  config: ServerConfig
  tools: ToolInfo[]
  lastError: string | null
  connectedAt: number | null
  lastCheckedAt: number | null
  retryCount: number
  /** Сколько раз сервер автоматически перезапускался после падения (ТЗ п.9). */
  autoRestarts: number
  /**
   * Падений подряд без стабилизации (ТЗ п.2, circuit breaker). Растёт на каждом
   * неудачном connect и на каждом крахе уже подключённого сервера; обнуляется,
   * только когда соединение прожило окно стабильности или после ручного
   * переподключения. Достиг порога → размыкаем breaker, статус degraded.
   */
  consecutiveFailures: number
  /** Тулы показаны из персистентного кэша, процесс ещё не поднят (ленивый старт, ТЗ п.7). */
  lazyPending: boolean
}

export type LogLevel = "debug" | "info" | "warn" | "error"

export interface LogEntry {
  id: number
  timestamp: number
  level: LogLevel
  server: string | null
  message: string
}

/** Tool info as exposed on the dashboard, with hub-level settings applied. */
export interface ToolSnapshot extends ToolInfo {
  /** Is the tool exposed on the hub endpoint (checkbox state) */
  enabled: boolean
  /** The description the model actually sees (after compact mode / overrides) */
  effectiveDescription: string
  /** True when there is a manual per-tool description override */
  hasOverride: boolean
  /** Recommended (most useful) tool — highlighted in the UI */
  recommended: boolean
  /** Estimated tokens this tool adds to the model's context in tools/list (effective description + schema) */
  tokenEstimate: number
  /** Effective result-size cap for THIS tool (override > curated default > global). null = unlimited */
  resultLimit: number | null
  /** True when the user set a per-tool limit manually */
  hasLimitOverride: boolean
  /** Инструмент скрыт оверрайдом (hidden: true в tool-overrides.json) — модель его не видит. */
  hidden: boolean
  /** Токены ОРИГИНАЛЬНОГО описания+схемы — чтобы показать экономию от оверрайда. */
  originalTokens: number
  /** Оверрайд устарел: оригинал изменился с момента правки (originalHash разошёлся). */
  overrideStale: boolean
  /** Снимок оригинала на момент правки оверрайда (для диффа в UI). */
  overrideOriginalSnapshot?: string
}

/** Serializable snapshot for the dashboard API */
export interface ServerSnapshot {
  playwrightPanelActive?: boolean
  name: string
  /** Short prefix the model sees in tool names (equals name when aliases are off/not shorter) */
  alias: string
  status: ServerStatus
  command: string
  args: string[]
  enabled: boolean
  toolCount: number
  /** Tools exposed to the model (enabled only) */
  enabledToolCount: number
  /** Estimated tokens the ENABLED tools of this server add to tools/list */
  enabledTokens: number
  /** Estimated tokens if ALL tools of this server were enabled */
  totalTokens: number
  tools: ToolSnapshot[]
  lastError: string | null
  connectedAt: number | null
  lastCheckedAt: number | null
  retryCount: number
  /** Сколько раз сервер автоматически перезапускался после падения (ТЗ п.9). */
  autoRestarts: number
  /** Падений подряд без стабилизации (ТЗ п.2). При достижении порога breaker размыкается. */
  consecutiveFailures: number
  /**
   * Per-server лимит результата (символы) из mcp-servers.json (ТЗ п.1). null =
   * не задан на сервере (действует глобальный/курируемый). Показывается в UI.
   */
  serverMaxResultChars: number | null
  /** Per-server таймаут вызова инструмента (мс) из mcp-servers.json (ТЗ п.1). Действующий (с дефолтом). */
  callTimeoutMs: number
  /** Задан ли callTimeoutMs явно на сервере (иначе показываем глобальный дефолт). */
  hasCallTimeoutOverride: boolean
  /**
   * Замеренный расход ОЗУ сервером в МБ, `null` если сервер не замеряли (Д61).
   * Источник — `lib/mcp-hub/memory-baseline.json` (стенд
   * `scripts/measure-mcp-memory.mjs`, серверы поднимаются по одному).
   */
  measuredMemMb: number | null
  /**
   * Что именно означает `measuredMemMb` (Д62):
   * - `running` — пик рабочего сервера, дошедшего до готовности;
   * - `startup-attempt` — пик НЕУДАЧНОЙ попытки запуска (сервер упал, но npx успел
   *   скачать пакет и занять память). Смешивать эти две величины нельзя: иначе по
   *   бейджу неотличимо, работает сервер или только тратит память перед падением.
   * `null` — сервер не замеряли.
   */
  memMeasureKind: "running" | "startup-attempt" | null
  /** Тулы показаны из кэша, процесс поднимется при первом вызове (ленивый старт, ТЗ п.7). */
  lazyPending: boolean
  /**
   * Виртуальный сервер хаба (SYSTEM): своего процесса нет, поэтому в карточке
   * не показываем ни «Переподключить», ни выключатель сервера — только галочки
   * инструментов.
   */
  virtual?: boolean
  /** Откуда сервер определён: заводской mcp-servers.json или пользовательский user-servers.json. */
  source: ServerSource
  /** Тип источника инструментов: stdio | http | sse | cli | plugin. */
  transport: TransportKind
  /** URL удалённого MCP (transport http/sse) — для отображения в форме/списке. */
  url?: string
  /** Живой замер памяти (ТЗ п.1.3): null = ещё не замеряли. */
  memory: {
    label: MemoryLabel
    bytes: number | null
    measuredAt: number | null
    startupMs: number | null
    /** Подряд неудачных замеров (>= 3 — UI показывает «замер не удаётся»). */
    failCount: number
    lastError: string | null
  } | null
  /** Среднее время выполнения cli-инструментов, мс (метрика вместо памяти). */
  avgRunMs: number | null
  /** Сколько инструментов скрыто оверрайдами. */
  hiddenToolCount: number
  /** Сколько инструментов имеют оверрайд описания. */
  overrideCount: number
  /** Сколько оверрайдов устарело (оригинал изменился). */
  staleOverrideCount: number
  /** Экономия токенов от оверрайдов и скрытий на каждый ход, ток./ход. */
  overrideSavings: number
}

import type { UsageSnapshot } from "./usage-stats"

export interface HubSnapshot {
  logging: { enabled: boolean; level: LogLevel }
  initialized: boolean
  initializedAt: number | null
  /** Предупреждения конфигурации хаба (например, нет заводского mcp-servers.json). */
  warnings?: string[]
  allowedDirectories: string[]
  /** false = список директорий НЕ применяется: доступны все диски, браузерам — любой file://. */
  dirsEnforced: boolean
  /** Разрешённые сайты (origin'ы) для браузерных/сетевых тулов. Пусто = все http(s) запрещены. */
  allowedOrigins: string[]
  /** false = список НЕ применяется, разрешены любые сайты (галочка в UI снята). */
  originsEnforced: boolean
  /** true = встроенный run_command доступен модели. По умолчанию false. */
  bashEnabled: boolean
  /**
   * Настройки каскадного поиска. Нужны UI, чтобы отрисовать галочки поиска из
   * снапшота: состояние модели в usage.search показывает лишь idle/ready, а
   * хранение весов на диске оттуда не вывести.
   */
  search: SearchSettings
  /**
   * Настройки гейта по ОЗУ. В снапшоте, потому что карточка настроек рисует свои
   * поля из него же — иначе UI не знал бы текущие порог и резерв.
   */
  memoryGuard: MemoryGuardSettings
  /** Гибридный кодовый индекс: галочка и пороги для карточки в «Поведение агента». */
  codeIndex: CodeIndexSettings
  descriptionMode: DescriptionMode
  schemaMode: SchemaMode
  toolExposureMode: ToolExposureMode
  maxResultChars: number | null
  cleanResults: boolean
  serverAliases: boolean
  activePreset: string | null
  /** Ленивый старт серверов включён (ТЗ п.7). */
  lazyStart: boolean
  /** Idle-shutdown ленивых серверов: минут без вызовов до гашения процесса. null = выкл. */
  idleShutdownMinutes: number | null
  /** Максимум строк/элементов в схлопнутом списке (схема + первые N + read_more). 0/null = выкл. */
  listMaxRows: number | null
  /** Авто-since-фильтр логов включён (только новые записи при повторном вызове). */
  logSinceAuto: boolean
  /** Экономия на tools/list: сокращать описания при повторном запросе неизменной ревизии (default: on). */
  toolListShortenUnchanged: boolean
  /** Разрешить LLM-воркеров (hub__delegate/hub__task_status) для внешних подключений /api/mcp. */
  delegateExternalEnabled: boolean
  /** ТЗ бенча §3а: автодоиспытание quota-deferred пар после сброса лимита (дефолт ВЫКЛ). */
  benchAutoResume: boolean
  /** Фильтр известного шума в console/network-логах. */
  noiseFilter: boolean
  /** Dedup/diff текстовых наблюдений (snapshot/console/network). */
  dedupResults: boolean
  /** Diff скриншотов (маркер «без изменений» / crop). */
  screenshotDiff: boolean
  /** Максимальная ширина полного скриншота (даунскейл). null = без уменьшения. */
  screenshotMaxWidth: number | null
  /** Качество jpeg при перекодировании полного скриншота. */
  screenshotJpegQuality: number
  /** Предел итераций цикла Coding Agent за один ход — плитка «Настройки» рисует поле из него. */
  agentMaxIterations: number
  /**
   * Ревизия набора экспонируемых инструментов — стабильный короткий хэш
   * (ETag). Меняется при любом изменении состава/описаний/схем tools. Клиент,
   * у которого уже есть список этой ревизии, может не перезапрашивать
   * (listChanged), а хаб — отдать сокращённую версию (ТЗ доп. п.3).
   */
  toolsRevision: string
  /** Аналитика потребления за текущую сессию хаба: топ инструментов по отданным символам + экономия. */
  usage: UsageSnapshot
  servers: ServerSnapshot[]
  totals: {
    servers: number
    connected: number
    errored: number
    /** Серверы с разомкнутым circuit breaker (degraded), ТЗ п.2. */
    degraded: number
    disabled: number
    tools: number
    enabledTools: number
    /** Estimated tokens ALL enabled tools would cost if exposed directly */
    enabledTokens: number
    /** Estimated tokens the ACTUAL tools/list costs (= enabledTokens in "all" mode, hot core + meta-tools in "hybrid") */
    exposedTokens: number
    /**
     * Доступная ОЗУ (МБ) — величина, при исчерпании которой процесс убьёт
     * OOM-killer. В контейнере считается по лимиту cgroup, а не по памяти
     * хоста (Д62).
     */
    memoryAvailableMb: number
    /** Общая ОЗУ (МБ): лимит cgroup, если задан, иначе память машины (Д62). */
    memoryTotalMb: number
  }
}
