/**
 * ARCH7 §2.2 (этап 7.2): контракт конвейера вызова инструмента.
 *
 * Конвейер — одна реализация для всех трёх водителей. Состояние вызова
 * (`PipelineState`) проходит десять стадий строго по порядку; стадия
 * возвращает `{ next: true }` (продолжить) или `{ result }` (готовый ответ —
 * например, отказ с понятным текстом или ответ из кэша). Отказ ДО исполнения
 * бросается `PreExecutionError` (журнал действий снимает запись).
 *
 * Хаб предоставляет конвейеру свои возможности через `HubPipelinePort` —
 * интерфейс, а не поля менеджера: стадии тестируются на фейковом порте
 * (tests/contracts/tool-call-pipeline.test.ts), а этап 7.5 переносит
 * реализацию порта в server-lifecycle / tool-directory.
 */
import type { ConsumerProfile } from "./profile"
import type { PermissionDecision } from "./permissions"
import type { TransportKind } from "../types"

/** Диагностика прогона из UI (кнопка «до/после»): сырой и итоговый результат. */
export interface CallDiagnostics {
  /** Результат ровно как вернул downstream-сервер, до любой обработки. */
  raw?: unknown
  /** Итоговый результат после всей чистки/дедупа/капа — то, что увидит модель. */
  cleaned?: unknown
  rawChars?: number
  cleanedChars?: number
  /** Сработал дедуп (идентичный результат заменён маркером). */
  dedupHit?: boolean
  /** Отдан diff/crop вместо полного результата. */
  diffHit?: boolean
  /** Результат обрезан по лимиту размера. */
  truncated?: boolean
  /** Была ли вообще включена базовая чистка результатов в момент вызова. */
  cleanEnabled?: boolean
}

/** ARCH7 §2.2 + §2.6 (этап 7.6): десять стадий и две стадии хуков проекта (PreToolUse, PostToolUse). */
// S13: массив используется только через typeof ниже для StageId — значение нужно TS,
// предупреждение no-unused-vars ложное.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const STAGE_IDS = ["resolve", "normalize-args", "pre-tool-use", "access", "guards", "confirm", "journal", "execute", "post", "post-tool-use", "ingest", "record"] as const
export type StageId = (typeof STAGE_IDS)[number]

/** Куда уходит вызов после разбора имени. */
export type CallTarget =
  | { readonly kind: "bash"; readonly viaCallTool: boolean }
  | { readonly kind: "native"; readonly name: string; readonly viaCallTool: boolean }
  | { readonly kind: "nested-call-tool" }
  | { readonly kind: "batch" }
  | { readonly kind: "delegate"; readonly name: string }
  | { readonly kind: "search" }
  | { readonly kind: "server"; readonly server: string; readonly tool: string; readonly transport: TransportKind }

export interface PipelineRequest {
  name: string
  args: Record<string, unknown> | undefined
  /** Вызов пришёл через /api/mcp (флаг «Разрешить для внешних подключений» у делегата). */
  external: boolean
  signal?: AbortSignal
  diag?: CallDiagnostics
  /** `endpoint` — общий диспетчер (встроенные + серверы); `server` — только server__tool (консоль инструментов UI). */
  entry: "endpoint" | "server"
  /**
   * ARCH7 §2.3 (этап 7.4): подтверждение правила ask при профиле `elicit`
   * (токен guarded) — даёт водитель (MRTR или очередь одобрения в UI хаба).
   * Нет функции — правило без ответа, режим dontAsk: отказ с подсказкой.
   */
  confirm?: (ask: ConfirmAsk) => Promise<ConfirmOutcome>
  /** ARCH7 §7.1: прогресс downstream-вызова — водителю (клиент, UI, телеметрия), не в контекст модели. */
  onProgress?: (progress: CallProgress) => void
}

/** Запрос подтверждения опасного вызова (правило ask). */
export interface ConfirmAsk {
  name: string
  args: Record<string, unknown> | undefined
  rule: string
}

/** approve — исполнить; deny — отказ с подсказкой; result — готовый ответ клиенту (MRTR «нужен ввод»). */
export type ConfirmOutcome = { readonly kind: "approve" } | { readonly kind: "deny"; readonly message: string } | { readonly kind: "result"; readonly result: unknown }

/** Уведомление о прогрессе (MCP notifications/progress). */
export interface CallProgress {
  progress: number
  total?: number
  message?: string
}

export interface PipelineState {
  readonly request: PipelineRequest
  readonly profile: ConsumerProfile
  /** Текущее имя и аргументы вызова (стадии могут их заменить: алиас, развёртка call_tool, нормализация). */
  name: string
  args: Record<string, unknown> | undefined
  target?: CallTarget
  decision?: PermissionDecision
  /** Стадии, через которые прошёл вызов (контрактные тесты и отладка). */
  readonly trace: StageId[]
  /** Сработавшие правила нормализации. */
  normalized: string[]
  journalId?: number
  /* --- состояние исполнения server-цели --- */
  callArgs?: Record<string, unknown>
  argsKey?: string
  cacheKey?: string
  ttl?: number
  ttlUsable?: boolean
  isLogTool?: boolean
  sinceMs?: number
  callStartedAt?: number
  rawChars?: number
  dedupHit?: boolean
  diffHit?: boolean
  /** Повторный вызов транспорта с другими аргументами (повтор edit_file в стадии post). */
  invoke?: (overrideArgs?: Record<string, unknown>) => Promise<unknown>
  result?: unknown
  /** Результат дала стадия до исполнения сервера (отказ, кэш, встроенный инструмент, cli/plugin): post/ingest пропущены, record только закрывает журнал. */
  earlyResult?: boolean
  /** ARCH7 7.6: стадия, давшая ранний результат (хуки PostToolUse идут и после исполнителей стадии execute). */
  earlyFrom?: StageId
  /** ARCH7 7.6: прежнее имя, разрешённое алиасом TOOL_ALIASES (правила доступа проверяются и по нему). */
  aliasedFrom?: string
  /**
   * ARCH7 7.6b: аргументы вызова под прежним именем (до переноса алиасом). Правила
   * доступа по прежнему имени сверяются с ними; журнал агентского читателя — тоже.
   */
  aliasedArgs?: Record<string, unknown>
  /**
   * ARCH7 7.6b (§4.2): вызов читателя filesystem-сервера агентом перенаправлен на
   * read_file_range (AGENT_READER_ALIASES). Сервер и инструмент — исходные: по их
   * схеме нормализуются исходные аргументы, журнал пишет исходное имя.
   */
  readerAlias?: { readonly server: string; readonly tool: string }
}

export type StageResult = { readonly next: true } | { readonly result: unknown }
export const NEXT: StageResult = Object.freeze({ next: true })

export interface PipelineStage {
  readonly id: StageId
  /**
   * Мягкий отказ всей стадии (§5.5): исключение не роняет вызов — состояние
   * остаётся как до стадии, в телеметрию пишется stage_failed. Обязательные
   * стадии (access, guards, confirm, journal) и стадии с побочными эффектами
   * (execute, post) — false; внутри ingest мягко обёрнуты шаги dedup/screenshot.
   */
  readonly soft: boolean
  /**
   * ARCH7 §2.6 (этап 7.6): стадия идёт и после раннего результата стадии
   * execute (встроенный инструмент, консоль, batch_call, cli/plugin) — так хук
   * PostToolUse видит apply_patch и run_command. Отказы и ответы кэша её пропускают.
   */
  readonly afterExecuteResult?: boolean
  run(state: PipelineState, port: HubPipelinePort): Promise<StageResult>
}

/** Минимальный клиент MCP, нужный стадии execute (SDK Client совместим). */
export interface CallToolClient {
  callTool(
    params: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> },
    resultSchema?: undefined,
    options?: { signal?: AbortSignal; timeout?: number; maxTotalTimeout?: number; onprogress?: (progress: CallProgress) => void; resetTimeoutOnProgress?: boolean },
  ): Promise<unknown>
}

/** Живой вид подключённого сервера (поля читаются на момент обращения). */
export interface PipelineServerView {
  readonly name: string
  readonly transport: TransportKind
  readonly status: string
  readonly client: CallToolClient | null
  readonly playwrightPanel: boolean
  /** Строка запуска (command + args) — для признака «тяжёлого» сервера. */
  readonly launchLine: string
}

export interface PipelineLogger {
  info(server: string | null, message: string): void
  warn(server: string | null, message: string): void
  error(server: string | null, message: string): void
}

export interface PipelineUsageStats {
  record(server: string, tool: string, sample: { rawChars: number; sentChars: number; cacheHit?: boolean; dedupHit?: boolean; diffHit?: boolean }): void
  recordRule(rule: string, before: number, after: number): void
  recordSearchMiss(): void
}

export interface PipelineObservationDedup {
  process(server: string, tool: string, key: string, text: string): { action: "full" | "unchanged" | "diff"; text: string }
}

export interface PipelineClassifier {
  isConsole(server: string, tool: string): boolean
  isNetwork(server: string, tool: string): boolean
  isObservation(server: string, tool: string): boolean
  isScreenshot(server: string, tool: string): boolean
  isList(server: string, tool: string): boolean
}

export interface PipelineTtlCache {
  get(key: string): unknown
  set(key: string, value: unknown, ttlMs: number): void
}

export interface PipelineGate {
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>
}

/** Возможности хаба для стадий конвейера. */
export interface HubPipelinePort {
  readonly logger: PipelineLogger
  readonly usageStats: PipelineUsageStats
  readonly classifier: PipelineClassifier
  readonly dedup: PipelineObservationDedup
  readonly ttlCache: PipelineTtlCache
  /** Время прошлого вызова лог-инструмента (неявный since). */
  readonly lastToolCallAt: Map<string, number>
  backupBusy(): boolean
  /* resolve */
  resolvePrefix(prefix: string): string
  server(name: string): PipelineServerView | undefined
  /** Однозначные кандидаты голого имени среди разрешённых в проекте инструментов. */
  bareNameCandidates(bare: string): string[]
  isToolAllowedInContext(prefixedName: string): boolean
  /** Метрика «промах поиска»: вызов через call_tool вне топ-3 последней выдачи search_tools. */
  noteCallToolTarget(innerName: string): void
  /* normalize-args */
  inputSchemaOf(server: string, tool: string): Record<string, unknown> | undefined
  /* access */
  isToolEnabled(server: string, tool: string): boolean
  bashEnabled(): boolean
  delegateExternalEnabled(): boolean
  /* guards */
  guardSettings(): { allowedDirectories: string[]; dirsEnforced: boolean; allowedOrigins: string[]; originsEnforced: boolean }
  /* execute */
  lazyStart(): boolean
  ensureConnected(server: string): Promise<void>
  connectServer(server: string): Promise<void>
  markActivity(server: string): void
  callTimeout(server: string): number
  settings(): { logSinceAuto: boolean; dedupResults: boolean; noiseFilter: boolean; cleanResults: boolean; listMaxRows: number | null; screenshots: boolean; screenshotMaxWidth: number | null; screenshotJpegQuality: number }
  inFlight(server: string, delta: 1 | -1): void
  heavyServerGate(server: string): PipelineGate
  heavyGate(): PipelineGate
  callCliTool(server: string, tool: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<unknown>
  callPluginTool(server: string, tool: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<unknown>
  callBashTool(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  callNativeTool(name: string, args: Record<string, unknown>): Promise<unknown>
  callBatch(args: Record<string, unknown>, opts: { external?: boolean; signal?: AbortSignal }): Promise<unknown>
  callDelegateTool(name: string, args: Record<string, unknown>): Promise<unknown>
  callSearchTools(args: Record<string, unknown> | undefined): Promise<unknown>
  /* post */
  retryEditWithWhitespaceTolerance(server: string, callArgs: Record<string, unknown> | undefined, invoke: (overrideArgs?: Record<string, unknown>) => Promise<unknown>, signal?: AbortSignal): Promise<unknown>
  markCodeIndexFilesDirty(paths: string[]): void
  /* ingest */
  cleanResult<T>(result: T): T
  mapTextBlocks<T>(result: T, fn: (text: string, blockIndex: number) => string): T
  /** `diff: false` — без сравнения с прошлым кадром (экономия, зависящая от контекста клиента, выключена), только даунскейл. */
  processScreenshots<T>(server: string, tool: string, key: string, result: T, opts?: { diff: boolean }): { result: T; unchangedHit: boolean; cropHit: boolean; downscaleHit: boolean }
  applyListCap<T>(server: string, tool: string, result: T): T
  truncateResult<T>(server: string, tool: string, result: T): T
  /** ARCH7 7.6b: полный текст в хранилище результатов хаба (дочитка recall); null — хранилище не приняло. */
  archiveText(server: string, tool: string, text: string): string | null
}
