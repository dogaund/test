import { compactDescription, compactSchema } from "../../presets"
import { bareDeniedTools, ruleDenyMessage, schemaDeniedByRules, type PermissionRules } from "../../pipeline/permissions"
import type { ToolDef } from "../../protocol"
import { toolParts } from "../../effective-calls"
import { isDelegationTool } from "../delegation-context"
import { isReadOnlyTool } from "../classify"
import { isRecallToolName } from "../../defaults/core-tools"
import type { AccessSpec } from "./policy/build"

/**
 * ТЗ-АРХ-1, Столп 3 (§3.6): единый SSOT метаданных и правил видимости
 * инструментов для ВСЕХ контуров (нативные, сессионные, code-index,
 * delegate, внешние MCP).
 *
 * Одна и та же матрица используется И для генерации схем
 * (`buildSchemasForTurn`), И для рантайм-проверки вызова (`checkAccess`) —
 * расхождение «опубликовано, но запрещено» / «не опубликовано, но доступно»
 * физически невозможно (закрывает B-05: утечку схем `phase_checkpoint`,
 * `rollback_edits`, `recovery__resolve` в ходы, где они не нужны, и их
 * бесполезные токены в каждом запросе).
 *
 * `compactToolDef` применяется ЦЕНТРАЛИЗОВАННО ко всем инструментам на
 * выходе `buildSchemasForTurn` — включая сессионные TASK/NOTES/ASK/
 * RECOVERY/RECALL и нативные инструменты хаба, которые прежде уходили
 * провайдеру с полноразмерными описениями и схемами (−1.5…2.5k
 * токенов/запрос, §6 слой 2).
 */

export interface ToolVisibilityContext {
  poolMode: "worker" | "router" | "supervisor"
  /** ARCH6 §4.2: ось доступа политики хода (только чтение, отказ Phase Checkpoint). */
  access: AccessSpec
  hasUnresolvedRecovery: boolean
  workerScoutAvailable: boolean
  allowedServers: string[]
  codeIndexEnabled: boolean
  /** Имена, исключённые пользователем из состава запроса (requestExclusions). */
  requestExclusions: ReadonlySet<string>
  /**
   * ARCH7 §2.6: правила доступа проекта. Запрет голым именем (`deny: ["fs__write_file"]`)
   * убирает инструмент из схем и отказывает в рантайме; запреты по шаблону
   * проверяют стадия access конвейера и водитель чата по аргументам вызова.
   */
  permissions?: PermissionRules
}

export interface ToolAccessDecision {
  allowed: boolean
  denyReason?: string
  /** Любой отказ/ошибка инструмента учитывается в loopGuard (§3.7.1). */
  countTowardLoopGuard: boolean
}

const ALWAYS_COUNT: ToolAccessDecision = { allowed: true, countTowardLoopGuard: true }

/**
 * ТЗ-АРХ-2 (P0-1): встроенные «серверы» сессионных/нативных инструментов
 * хаба НЕ зависят от project.settings.toolServers (разрешённый список касается
 * ТОЛЬКО внешних MCP-серверов). Раньше при любом непустом toolServers
 * инструменты tasks__*, notes__*, recall и recovery__resolve
 * полностью выпадали из toolsForTurn — модель теряла трекер задач и заметки,
 * а recovery-механика прерванных действий становилась недоступной.
 */
export const BUILTIN_TOOL_SERVERS: ReadonlySet<string> = new Set([
  "tasks",
  "notes",
  "context",
  "recovery",
  "hub",
])

/** Серверная часть имени (до последнего "__") — для фильтра allowedServers. */
function toolServerPrefix(name: string): string {
  return name.includes("__") ? name.slice(0, name.lastIndexOf("__")) : ""
}

export class ToolCatalog {
  /**
   * Единая матрица видимости (§3.6). Используется и в `toolsForTurn`
   * (генерация схем), и в диспетчере цикла (рантайм-проверка вызова).
   */
  checkAccess(name: string, ctx: ToolVisibilityContext): ToolAccessDecision {
    const bare = toolParts(name).tool
    // ARCH7 7.6 (§4.2): recall — сессионный инструмент дочитки (архив чата/воркера,
    // art_); его прежние имена (context__recall, read_result, hub__recall) —
    // алиасы, которые сессия разрешает сама. Хабовый recall агенту не публикуется.
    if (isRecallToolName(name)) return ALWAYS_COUNT
    // Фикс B-05: Phase Checkpoint — только в экономии, только вне плана и
    // только под экспериментом. Прежде схема грузилась всем и всегда, а
    // вызов отказывал в рантайме — чистая утечка токенов в Quality.
    if (bare === "phase_checkpoint") {
      // ARCH6: порядок проверок (методика → экономия → план) зафиксирован в политике.
      if (ctx.access.phaseCheckpointDenial) return { allowed: false, denyReason: ctx.access.phaseCheckpointDenial, countTowardLoopGuard: true }
      return ALWAYS_COUNT
    }
    // Фикс B-05: откат правок делегированной задачи — только у роутера
    // (worker/supervisor не имеют задач в пуле и своей таблицы правок).
    if (bare === "rollback_edits") {
      if (ctx.poolMode !== "router") return { allowed: false, denyReason: "rollback_edits доступен только в режиме РОУТЕР", countTowardLoopGuard: true }
      if (ctx.access.readOnly) return { allowed: false, denyReason: "rollback_edits недоступен в режиме плана", countTowardLoopGuard: true }
      return ALWAYS_COUNT
    }
    // Фикс B-05: пустая схема recovery__resolve грузилась в 99% запросов.
    // Полное имя: «recovery__resolve» парсится как server="recovery" +
    // tool="resolve", поэтому сравниваем по имени целиком.
    if (name === "recovery__resolve") {
      if (!ctx.hasUnresolvedRecovery) return { allowed: false, denyReason: "незакрытых прерванных действий нет", countTowardLoopGuard: true }
      return ALWAYS_COUNT
    }
    // Делегирование: только роутер (+ read-only разведчик в worker/supervisor
    // под экспериментом explore-scout, ТЗ-c22 E-01a).
    if (isDelegationTool(name)) {
      if (ctx.access.readOnly && bare !== "delegate_explore") return { allowed: false, denyReason: "делегирование недоступно в режиме плана", countTowardLoopGuard: true }
      if (ctx.poolMode === "router") return ALWAYS_COUNT
      if (bare === "delegate_explore" && ctx.workerScoutAvailable) return ALWAYS_COUNT
      return { allowed: false, denyReason: "Делегирование доступно только в режиме РОУТЕР", countTowardLoopGuard: true }
    }
    // Режим плана: пишущие инструменты недоступны (схема и вызов).
    if (ctx.access.readOnly && !isReadOnlyTool(name) && name !== "search_tools" && name !== "call_tool" && name !== "batch_call"
      && !name.startsWith("tasks__") && !name.startsWith("notes__") && bare !== "ask_user") {
      return { allowed: false, denyReason: "заблокировано режимом плана: доступны только инструменты чтения", countTowardLoopGuard: true }
    }
    // ТЗ-АРХ-2 (P0-1c): симметрия публикации и рантайма — для НЕвстроенных
    // серверных инструментов фильтр allowedServers действует и в checkAccess:
    // «опубликовано, но запрещено» и «не опубликовано, но доступно» исключены.
    const server = toolServerPrefix(name)
    if (server && !BUILTIN_TOOL_SERVERS.has(server) && ctx.allowedServers.length > 0 && !ctx.allowedServers.includes(server)) {
      return { allowed: false, denyReason: `сервер «${server}» не разрешён настройками проекта`, countTowardLoopGuard: true }
    }
    // ARCH7 §2.6: запрет голым именем — инструмент не публикуется и не исполняется.
    const bareDeny = bareDeniedTools(ctx.permissions).find(rule => schemaDeniedByRules({ deny: [rule.raw] }, name))
    if (bareDeny) return { allowed: false, denyReason: ruleDenyMessage(bareDeny.raw), countTowardLoopGuard: true }
    // Исключения пользователя из состава запроса.
    if (ctx.requestExclusions.has(name)) {
      return { allowed: false, denyReason: "Инструмент исключён из состава запроса и не будет выполнен", countTowardLoopGuard: true }
    }
    return ALWAYS_COUNT
  }

  /**
   * Централизованное сжатие определения инструмента (§3.6, фикс B-05):
   * compactSchema к inputSchema + однострочное описание. Критичные
   * enum-значения и required сохраняются без искажений.
   */
  compactToolDef(tool: ToolDef): ToolDef {
    const { server, tool: bare } = toolParts(tool.name)
    return {
      ...tool,
      description: compactDescription(server, bare, tool.description),
      inputSchema: tool.inputSchema ? compactSchema(tool.inputSchema as Record<string, unknown>) : tool.inputSchema,
    }
  }

  /**
   * Сборка схем хода: фильтрация по единой матрице видимости +
   * централизованное сжатие. Вызывается из `toolsForTurn` один раз
   * (и передаётся в buildMessages/предпросмотры — c17 D-11).
   *
   * ТЗ-АРХ-2 (P0-1): дедупликация по имени на уровне каталога — повторная
   * публикация одного имени (двойная передач сессионных инструментов в
   * сборщике) исключена конструктивно: HTTP 400 «Tool names must be unique»
   * и лишние 600–900 токенов схем невозможны. Фильтр allowedServers не
   * касается встроенных серверов (BUILTIN_TOOL_SERVERS).
   */
  buildSchemasForTurn(all: ToolDef[], ctx: ToolVisibilityContext): ToolDef[] {
    const visible: ToolDef[] = []
    const seen = new Set<string>()
    for (const tool of all) {
      if (seen.has(tool.name)) continue
      const server = toolServerPrefix(tool.name)
      // Серверные инструменты — только из разрешённого списка проекта;
      // встроенные (tasks/notes/context/recovery/hub) — всегда.
      if (server && !BUILTIN_TOOL_SERVERS.has(server) && ctx.allowedServers.length && !ctx.allowedServers.includes(server)) continue
      if (!this.checkAccess(tool.name, ctx).allowed) continue
      seen.add(tool.name)
      visible.push(this.compactToolDef(tool))
    }
    return visible
  }
}
