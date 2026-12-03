import { AsyncLocalStorage } from "node:async_hooks"
import type { PermissionRules } from "../pipeline/permissions"
import type { ProjectHooks } from "../pipeline/hooks"
import type { ExternalAccessProfile } from "../types"
/**
 * Контекст вызова из панели браузера/агентского чата (ТЗ-3 B10): chatId
 * привязывает артефакты result-store к чату; allowedServers — фильтр серверов
 * проекта (project.settings.toolServers): undefined/[] = все серверы разрешены.
 *
 * ТЗ-4 (аудит c6, N-01/N-02): projectDir — каталог проекта чата. Это база для
 * ОТНОСИТЕЛЬНЫХ путей встроенных инструментов хаба (apply_patch, grep_files,
 * read_file_range), baseline-снапшотов и диффа: раньше относительный путь из
 * заголовка «*** Update File: a.ts» резолвился в allowedDirectories[0] (apply_patch),
 * process.cwd() (fileScope/снапшоты) — при 2+ разрешённых каталогах патч мог
 * попасть в ЧУЖОЙ проект, а fileDiff/откат возвращали null/unavailable.
 */
export interface BrowserPanelCallContext {
  /** Чат, к которому привязываются артефакты result-store. Для контекста воркера
 *  (caller: 'worker') не задаётся: артефаты задачи живут в собственном
 *  хранилище воркера, а не в чате-заказчике. */
  chatId?: string
  allowedServers?: string[]
  /** Каталог проекта (project.dir) для резолва относительных путей хаб-инструментов. */
  projectDir?: string
  /**
   * c14 (аудит c13, дефект 1): КТО работает внутри контекста. Раньше признак
   * «вызов напрямую из агентского чата» выводился из наличия chatId — но стор
   * AsyncLocalStorage наследуется таймерами/microtask-цепочками, и воркер
   * delegate/delegate_explore, запущенный планировщиком ПОВЕРХ агентского
   * вызова, получал тот же store: менеджер считал его «агентом» и отдавал
   * сырой неочищенный результат, который WorkerSession никак не нормализовал.
   *
   * - 'agent' — Coding Agent: менеджер отдаёт сырой результат (t=0-чистку
   *   выполняет сама сессия агента: ingestToolResult + arrivalCap + art_);
   * - 'worker' — делегированный воркер: менеджер чистит как для внешнего
   *   клиента (cleanResult/шум/дедуп/капы), воркер дополнительно применяет
   *   свой входной контур (typ caps + ingest);
   * - 'mcp' / undefined — внешний /api/mcp: прежнее поведение.
   *
   * Обратная совместимость: контексты без явного caller, но с chatId,
   * трактуются как 'agent' (единственный легаси-источник chatId — чат агента).
   */
  caller?: "agent" | "worker" | "mcp"
  /**
   * c14 (дефект 1): изоляция наблюдений воркера. Дедуп результатов, since-фильтр
   * логов и TTL-ключи менеджера глобальны по (инструмент, аргументы); без
   * scope разные задачи воркеров делили бы состояние («чтение не изменилось
   * с прошлого вызова» ДРУГОЙ задачи). Для воркеров сюда кладётся id задачи.
   */
  dedupScope?: string
  /**
   * ARCH7 §2.6 (этап 7.2): правила доступа проекта deny/ask/allow. Стадии
   * access/confirm конвейера хаба применяют их к каждому вызову (в т.ч. к
   * шагам batch_call и цели call_tool); воркер наследует правила заказчика.
   */
  permissions?: PermissionRules
  /** ARCH7 §2.6 (этап 7.6): хуки проекта — стадии конвейера; воркер наследует хуки заказчика. */
  hooks?: ProjectHooks
  /**
   * ARCH7 §2.3 (этап 7.4): вызов внешнего клиента /api/mcp через
   * ExternalMcpDriver — токен, его профиль доступа и ключ внешней сессии.
   * Отсутствует у чата, воркера и прежних вызовов без водителя (консоль UI).
   */
  external?: ExternalCallScope
}

export interface ExternalCallScope {
  tokenId: string
  access: ExternalAccessProfile
  /** Экономия, зависящая от контекста клиента (у trusted — всегда false). */
  economy: boolean
  sessionKey: string
}
const global = globalThis as typeof globalThis & { __hubBrowserPanelContext?: AsyncLocalStorage<BrowserPanelCallContext> }
export const browserPanelContext = global.__hubBrowserPanelContext ??= new AsyncLocalStorage<BrowserPanelCallContext>()
