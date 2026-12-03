/**
 * Контракт хоста делегирования: минимальная поверхность хаба, нужная воркеру и
 * пулу. Реализуется McpHubManager (adapter-методы), передаётся в DelegateService
 * при создании. Через этот интерфейс подсистема:
 *  - вызывает инструменты хаба (со всей чисткой результатов);
 *  - резолвит whitelist в определения инструментов (имя/описание/схема);
 *  - классифицирует screenshot-инструменты (vision-маршрутизация);
 *  - сохраняет крупные выхлопы/изображения в result-store как артефакты;
 *  - пишет в кольцевой лог хаба.
 *
 * Отдельный интерфейс (а не прямой импорт менеджера) разрывает цикл импортов
 * manager ↔ delegate и упрощает тестирование на моках.
 */

import type { MemoryGuardSettings } from "../types"
import type { FileBaseline, LineDiff, RestoreResult } from "./file-edits"
import type { ToolDef, ChatMessage } from "../protocol"
import type { ResultBlock } from "./vision"

export interface HostToolResult {
  callOutcomes?: ChatMessage['economyCallOutcomes']
  content: ResultBlock[]
  /** MCP: вызов инструмента не удался. НЕ исход процесса (см. processes). */
  isError: boolean
  /** ТЗ V39-02: структурированные исходы процессов (прямой и развёрнутый вызов). */
  processes?: import("../process-outcome").ProcessOutcome[]
}

export interface DelegateHost {
  /** Вызывает инструмент хаба по полному имени ("server__tool" или алиас).
   *  ТЗ-3 (B10): context.allowedServers — фильтр серверов проекта
   *  (project.settings.toolServers); undefined/[] = все серверы разрешены.
   *  ТЗ-4 (аудит c6, N-01): context.projectDir — каталог проекта чата; база
   *  для относительных путей встроенных инструментов (apply_patch и др.). */
  runTool(prefixedName: string, args: Record<string, unknown>, signal?: AbortSignal, context?: { chatId?: string; allowedServers?: string[]; projectDir?: string; caller?: "agent" | "worker" | "mcp"; dedupScope?: string; permissions?: import("../pipeline/permissions").PermissionRules; hooks?: import("../pipeline/hooks").ProjectHooks }): Promise<HostToolResult>
  /**
   * Резолвит whitelist имён в определения инструментов (имя/описание/схема).
   * Неизвестные имена отбрасываются (возвращается только найденное).
   */
  resolveToolDefs(names: string[]): ToolDef[]
  /** true — инструмент относится к классу screenshot (ToolClassifier хаба). */
  isScreenshotTool(prefixedName: string): boolean
  /** Кладёт текст в result-store и возвращает id (или null, если слишком большой). */
  storeArtifact(label: string, text: string, chatId?: string): string | null
  /** Читает полное содержимое артефакта из result-store по id. null — если id неизвестен/протух. */
  readArtifact(id: string, chatId?: string): string | null
  /**
   * ДЕ25, снапшот/откат правок файлов. Три метода ОПЦИОНАЛЬНЫ: работа с ФС есть
   * только у менеджера (у него `node:fs` и разрешённые каталоги), а моки и
   * не-файловые хосты обязаны продолжать работать без них.
   *
   * `captureBaseline` — снять слепок ОДИН раз на файл за задачу, до первой
   * правки. Повторный вызов для того же пути — no-op, возвращает уже снятый
   * baseline: точка возврата обязана относиться к ПЕРВОМУ касанию.
   */
  captureBaseline?(taskId: string, toolName: string, args: Record<string, unknown>, targetPath?: string): FileBaseline | null
  /** Откат одного файла к baseline: запись байтов обратно либо удаление. */
  restoreBaseline?(taskId: string, path: string): RestoreResult
  /**
   * Построчный дифф `baseline ↔ текущее содержимое` — ТОЛЬКО для отчёта.
   * Чистая операция чтения: на надёжность отката не влияет.
   */
  currentDiff?(taskId: string, path: string): LineDiff | null
  /** Удаление снапшотов задачи (вытеснение из пула). */
  evictSnapshots?(taskId: string): void
  /**
   * Настройки гейта по ОЗУ из конфига хаба. ОПЦИОНАЛЬНЫЙ, как и методы работы с
   * ФС выше: конфиг читает только менеджер, а моки и не-файловые хосты обязаны
   * работать без него. Отсутствие метода = гейт берёт дефолты.
   */
  memoryGuard?(): MemoryGuardSettings
  /**
   * Доступная ОЗУ (МБ) и RSS процесса. Через хост, а не прямым импортом
   * system-memory: тестам нужно подсунуть нехватку памяти, не подменяя
   * системные вызовы целиком.
   */
  memoryUsage?(): { availableMb: number; rssMb: number }
  logger: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void }
}
