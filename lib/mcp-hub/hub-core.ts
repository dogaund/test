/**
 * ARCH7 §2.5 (этап 7.5): общие типы частей хаба после разделения McpHubManager.
 *
 * Модуль только с типами. Части хаба — server-lifecycle (регистрация,
 * подключение транспортов, перезагрузка конфигурации), server-health (ping,
 * idle-остановка, повторы, предохранитель, отсрочка по памяти), tool-directory
 * (агрегирование, поиск, ревизия списка), hub-snapshot, external-endpoint и
 * вспомогательные hub-* — связывает корень композиции hub.ts. Друг на друга
 * части ссылаются только через `HubCore` (импорт типов), поэтому рёбер импорта
 * времени выполнения между ними нет и новых циклов не возникает (R25).
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import type { ExperimentName } from "./defaults/experiments"
import type { ScreenshotDiff } from "./image-diff"
import type { RingLogger } from "./logger"
import type { ObservationDedup, TtlCache } from "./result-cache"
import type { ResultStore } from "./result-store"
import type { HubSettingsSnapshot } from "./settings-port"
import type { HubSnapshot, ServerState, ToolInfo } from "./types"
import type { UsageStats } from "./usage-stats"
import type { PipelineRequest } from "./pipeline/types"
import type { ServerLifecycle } from "./server-lifecycle"
import type { ServerHealth } from "./server-health"
import type { ToolDirectory } from "./tool-directory"
import type { ResultShaping } from "./hub-result-shaping"
import type { BuiltinTools } from "./hub-builtin-tools"
import type { HubSources } from "./hub-sources"
import type { DelegateBridge } from "./hub-delegation"

export interface ManagedServer {
  state: ServerState
  client: Client | null
  retryTimer: ReturnType<typeof setTimeout> | null
  /**
   * Таймер окна стабильности (ТЗ п.2): взводится на успешном connect. Если
   * соединение доживает до срабатывания — счётчик падений обнуляется. Крах
   * раньше срабатывания оставляет счётчик расти, что в итоге размыкает breaker.
   */
  stabilityTimer: ReturnType<typeof setTimeout> | null
  /**
   * Сервер упал (health-check/onclose) после успешного подключения и ждёт
   * авто-реконнекта. Следующий успешный connect засчитывается как авто-рестарт
   * (ТЗ п.9), после чего флаг сбрасывается.
   */
  downSinceConnect: boolean
}

export interface CachedServerTools {
  sig: string
  tools: ToolInfo[]
  at: number
}

/** Параметры общего диспетчера вызова (callFromEndpoint). */
export interface EndpointCallOptions {
  external?: boolean
  signal?: AbortSignal
  confirm?: PipelineRequest["confirm"]
  onProgress?: PipelineRequest["onProgress"]
}

/** Общее состояние и части хаба, доступные каждой части. */
export interface HubCore {
  readonly logger: RingLogger
  readonly servers: Map<string, ManagedServer>
  readonly usageStats: UsageStats
  /** Хранилище полных результатов для пагинации (recall, артефакты делегата). */
  readonly resultStore: ResultStore
  /** Дедуп/дифф повторных снапшотов, консоли, сети. */
  readonly dedup: ObservationDedup
  /** Diff скриншотов: маркер «без изменений» / crop изменившейся области. */
  readonly screenshotDiff: ScreenshotDiff
  /** TTL-кэш идемпотентных инструментов (read_file_range, code_* внешнего контура). */
  readonly ttlCache: TtlCache
  /** Время последнего вызова инструмента (ключ `server__tool`) — неявный since лог-инструментов. */
  readonly lastToolCallAt: Map<string, number>
  /** Снимок настроек на вызов (SettingsPort; перечитывание по mtime, без зеркал). */
  settings(): HubSettingsSnapshot
  /** Методика ТЗ(13) через порт. */
  experiment(name: ExperimentName): boolean
  /** Единый диспетчер вызова через ToolCallPipeline (batch, хост делегата). */
  callFromEndpoint(name: string, args: Record<string, unknown> | undefined, opts?: EndpointCallOptions): Promise<unknown>
  /** Снимок хаба (журнал «Health-check завершён» при старте). */
  getSnapshot(): HubSnapshot
  readonly lifecycle: ServerLifecycle
  readonly health: ServerHealth
  readonly directory: ToolDirectory
  readonly shaping: ResultShaping
  readonly builtins: BuiltinTools
  readonly sources: HubSources
  readonly delegation: DelegateBridge
}
