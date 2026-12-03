/**
 * ARCH7 §4 (этап 7.6): состав ядра инструментов агента (чат и воркер).
 *
 *  - постоянная часть: встроенные инструменты хаба (grep_files, read_file_range,
 *    code_outline / code_search / code_refs / code_symbol, apply_patch,
 *    batch_call) + прямые инструменты серверов ядра (fs__write_file, git status/diff
 *    при выключенной консоли), сессионные (tasks, notes, ask_user, recall)
 *    добавляет сессия;
 *  - условная часть: run_command (консоль), браузер — ОДИН набор (chrome-devtools
 *    по умолчанию, playwright при включённой панели), делегирование в роутере,
 *    search_tools / call_tool — только когда есть отложенные инструменты;
 *  - дубли функций скрыты по TOOL_OVERLAPS (пока виден заменитель);
 *  - прочие инструменты серверов ядра — отложены за search_tools;
 *  - сторонние серверы — порогово (§3.2): отложены, только если их схемы
 *    вместе > 10K токенов (методика lazy-threshold; без неё — всегда, как до 7.6).
 *
 * Порядок стабилен (meta → встроенные → прямые по имени): состав внутри хода
 * не перестраивается, кэш префикса цел. Чистая функция: тест — R29 и
 * tests/contracts/core-tools.test.ts.
 */
import { buildMetaTools, type AggregatedTool, type ExposedTool } from "./meta-tools"
import {
  AGENT_SCHEMA_EXCLUDED_NATIVE,
  BROWSER_SETS,
  DEFER_THRESHOLD_TOKENS,
  canonicalCoreServer,
  hiddenByOverlap,
  isCoreDirectTool,
  isCoreServer,
} from "./defaults/core-tools"

export interface CoreSetInput {
  /** Инструменты серверов (агентские описания/схемы), отсортированы по имени. */
  aggregated: readonly AggregatedTool[]
  /** Встроенные инструменты хаба, доступные в этом ходе (галочки SYSTEM, консоль, делегирование). */
  native: readonly ExposedTool[]
  /** Эффективный префикс сервера в именах. */
  prefixOf: (server: string) => string
  /** Методика lazy-tools: отложенная выдача включена. */
  lazy: boolean
  /** Методика lazy-threshold: сторонние серверы откладываются только выше порога. */
  threshold: boolean
  /** Включена панель Playwright — браузерный набор ядра playwright (§4.2). */
  playwrightPanel: boolean
  /** Оценка токенов схемы инструмента. */
  estimate: (tool: AggregatedTool) => number
  /** Галочка SYSTEM мета-инструмента (search_tools / call_tool). */
  metaEnabled: (name: string) => boolean
}

export interface CoreSet {
  tools: ExposedTool[]
  /** Отложенные инструменты по эффективному префиксу (для каталога групп). */
  deferred: Map<string, AggregatedTool[]>
}

/** Браузерный набор хода: один из присутствующих (playwright — при панели). */
function chosenBrowser(aggregated: readonly AggregatedTool[], playwrightPanel: boolean): string | null {
  const present = new Set(aggregated.map(t => canonicalCoreServer(t.server)).filter(s => BROWSER_SETS.includes(s)))
  if (present.has("playwright") && (playwrightPanel || !present.has("chrome-devtools"))) return "playwright"
  return present.has("chrome-devtools") ? "chrome-devtools" : null
}

export function buildAgentCoreSet(input: CoreSetInput): CoreSet {
  const native = input.native.filter(t => !AGENT_SCHEMA_EXCLUDED_NATIVE.includes(t.name))
  const nativeNames = new Set(native.map(t => t.name))
  const visible = (bare: string) => nativeNames.has(bare)
  const browser = chosenBrowser(input.aggregated, input.playwrightPanel)
  const direct: AggregatedTool[] = []
  const deferred: AggregatedTool[] = []
  const thirdParty: AggregatedTool[] = []
  for (const tool of input.aggregated) {
    const server = canonicalCoreServer(tool.server)
    // Дубль функции ядра: не в схемах, но находим поиском и вызываем по имени.
    if (hiddenByOverlap(server, tool.name, visible)) { deferred.push(tool); continue }
    if (isCoreServer(server)) {
      const otherBrowser = BROWSER_SETS.includes(server) && server !== browser
      if (!otherBrowser && isCoreDirectTool(server, tool.name)) direct.push(tool)
      else if (input.lazy) deferred.push(tool)
      else if (!otherBrowser) direct.push(tool)
      else deferred.push(tool)
      continue
    }
    thirdParty.push(tool)
  }
  if (thirdParty.length) {
    const tokens = thirdParty.reduce((sum, tool) => sum + input.estimate(tool), 0)
    const defer = input.lazy && (!input.threshold || tokens > DEFER_THRESHOLD_TOKENS)
    ;(defer ? deferred : direct).push(...thirdParty)
  }
  const groups = new Map<string, AggregatedTool[]>()
  for (const tool of deferred) {
    const prefix = input.prefixOf(tool.server)
    const list = groups.get(prefix) ?? []
    list.push(tool)
    groups.set(prefix, list)
  }
  const meta = groups.size
    ? buildMetaTools([...groups.entries()].map(([server, tools]) => ({ server, hiddenCount: tools.length }))).filter(t => input.metaEnabled(t.name))
    : []
  direct.sort((a, b) => (a.prefixedName < b.prefixedName ? -1 : a.prefixedName > b.prefixedName ? 1 : 0))
  return {
    tools: [
      ...meta,
      ...native,
      ...direct.map(t => ({ name: t.prefixedName, description: t.description ?? "", inputSchema: t.inputSchema })),
    ],
    deferred: groups,
  }
}

/**
 * Каталог отложенных групп для системного промпта (§3.2: имена групп с
 * описанием, а не имена всех отложенных инструментов). Детерминирован.
 */
export function formatDeferredGroups(groups: ReadonlyMap<string, readonly AggregatedTool[]>): string | null {
  if (!groups.size) return null
  const lines = [...groups.entries()]
    .map(([prefix, tools]) => `- ${prefix}: ${tools.length} (${[...new Set(tools.map(t => t.name))].sort().slice(0, 4).join(", ")}${tools.length > 4 ? ", …" : ""})`)
    .sort()
  return [
    "Отложенные инструменты хаба по группам (схемы — search_tools {server}, вызов — call_tool с точным именем server__tool):",
    ...lines,
  ].join("\n")
}
