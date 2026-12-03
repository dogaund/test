/**
 * ARCH7 §4 (этап 7.6): реестр ядра инструментов — клиент-безопасный модуль без
 * импортов (слой defaults/): им пользуются каталог хаба (tool-directory),
 * матрица видимости агента (ToolCatalog), воркер (resolveToolDefs) и гард R29.
 *
 * Правило §4.1: модели не дают выбирать между пересекающимися инструментами —
 * хаб публикует один инструмент на функцию. Дубль скрывается из схем, пока
 * виден инструмент ядра, который его заменяет (`TOOL_OVERLAPS`). Скрытый дубль
 * остаётся рабочим: он находится через search_tools и вызывается через
 * call_tool (так задумано для fs__edit_file) или прямым вызовом по имени.
 */

/** Канонические имена серверов по известным коротким префиксам. */
const SERVER_CANONICAL: Readonly<Record<string, string>> = Object.freeze({ fs: "filesystem", cdt: "chrome-devtools", pw: "playwright", "codebase-memory": "codebase-memory-mcp" })

/** Каноническое имя сервера (fs → filesystem, cdt → chrome-devtools, pw → playwright). */
export function canonicalCoreServer(server: string): string {
  return SERVER_CANONICAL[server] ?? server
}

/**
 * TOOL_OVERLAPS (§4.2): `<канонический сервер>__<инструмент>` → инструмент ядра,
 * который выполняет ту же функцию. Дубль скрыт из схем, пока заменитель виден
 * в наборе хода: при выключенном кодовом индексе code_* не видны — и
 * fs__list_directory, serena__find_symbol снова публикуются (условная часть
 * §4.2); при выключенной консоли нет run_command — git status/diff остаются.
 */
export const TOOL_OVERLAPS: Readonly<Record<string, string>> = Object.freeze({
  // Поиск по тексту — grep_files (сводка по файлам + совпадения).
  filesystem__search_files: "grep_files",
  serena__search_for_pattern: "grep_files",
  // Поиск символов — code_search.
  "codebase-memory-mcp__search_graph": "code_search",
  serena__find_symbol: "code_search",
  // Чтение — единственный читатель read_file_range; прямой вызов старого имени у агента
  // исполняет read_file_range (AGENT_READER_ALIASES, 7.6b), у внешнего клиента — сервер.
  filesystem__read_text_file: "read_file_range",
  filesystem__read_file: "read_file_range",
  // Структура — code_outline.
  filesystem__directory_tree: "code_outline",
  filesystem__list_directory: "code_outline",
  // Ссылки — code_refs(depth).
  serena__find_referencing_symbols: "code_refs",
  // Правка — apply_patch; fs__edit_file остаётся только через call_tool.
  filesystem__edit_file: "apply_patch",
  // Консоль хаба включена — состояние репозитория через run_command.
  git__git_status: "run_command",
  git__git_diff: "run_command",
})

/**
 * Серверы, инструменты которых входят в ядро (§4.2). У них прямо видны только
 * инструменты из CORE_DIRECT_TOOLS (минус скрытые TOOL_OVERLAPS), остальные —
 * отложены за search_tools/call_tool. Прочие серверы (context7, пользовательские)
 * отложены только порогово: когда их схемы вместе занимают больше
 * DEFER_THRESHOLD_TOKENS (§3.2).
 */
const CORE_DIRECT_TOOLS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  filesystem: Object.freeze(["write_file", "list_directory"]),
  git: Object.freeze(["git_status", "git_diff"]),
  "chrome-devtools": Object.freeze(["navigate_page", "take_snapshot"]),
  playwright: Object.freeze(["browser_navigate", "browser_snapshot"]),
  serena: Object.freeze(["find_symbol"]),
  "codebase-memory-mcp": Object.freeze([]),
})

/** Наборы браузерных инструментов: в ходе публикуется один (§4.2, условная часть). */
export const BROWSER_SETS: readonly string[] = Object.freeze(["chrome-devtools", "playwright"])

/** Встроенные инструменты хаба, которые ядро не публикует в схемах агента (§4.2, §4.3). */
export const AGENT_SCHEMA_EXCLUDED_NATIVE: readonly string[] = Object.freeze([
  // Карта репозитория уходит из схем в <state> (§4.3, эксперимент X3, методика repo-map-state).
  "repo_map",
  // У чата и воркера свой recall (архив сессии); хабовый recall — внешним клиентам.
  "recall",
])

/** Порог отложенной выдачи схем внешних серверов, токены (§3.2, Anthropic Tool Search). */
export const DEFER_THRESHOLD_TOKENS = 10_000
/** R29: схемы ядра + системный промпт ≤ 3K токенов на каждой из 4 политик (§4.1, §8.4). */
export const CORE_PROMPT_BUDGET_TOKENS = 3_000
/** R29: видимых инструментов не больше 20 (§4.1). */
export const CORE_VISIBLE_MAX = 20

/** Окно read_file_range по умолчанию (§4.2: 120 строк; X5 сравнивает с 200 — методика read-window-200). */
export const READ_WINDOW_DEFAULT = 120
export const READ_WINDOW_ALTERNATIVE = 200
/** Файл без диапазона читается целиком, если в нём не больше стольких строк; иначе — скелет (§4.2). */
export const READ_FULL_MAX_LINES = 400

/** Единый инструмент дочитки для всех потребителей (§2.2, §4.2). */
export const RECALL_TOOL_NAME = "recall"
/** Прежние имена инструмента дочитки — алиасы recall на одну мажорную версию. */
const RECALL_LEGACY_NAMES: readonly string[] = Object.freeze(["context__recall", "read_result", "hub__read_result", "hub__recall"])

/** Имя — инструмент дочитки (каноническое или прежнее). */
export function isRecallToolName(name: string): boolean {
  return name === RECALL_TOOL_NAME || RECALL_LEGACY_NAMES.includes(name)
}

/** Инструмент ядра, заменяющий `server__tool`, или undefined. */
function overlapReplacement(server: string, tool: string): string | undefined {
  return TOOL_OVERLAPS[`${canonicalCoreServer(server)}__${tool}`]
}

/** Сервер входит в ядро (его прочие инструменты всегда отложены). */
export function isCoreServer(server: string): boolean {
  return Object.prototype.hasOwnProperty.call(CORE_DIRECT_TOOLS, canonicalCoreServer(server))
}

/** Инструмент сервера ядра публикуется прямо (до проверки перекрытий). */
export function isCoreDirectTool(server: string, tool: string): boolean {
  return (CORE_DIRECT_TOOLS[canonicalCoreServer(server)] ?? []).includes(tool)
}

/**
 * Скрыт ли `server__tool` перекрытием: заменитель виден в наборе хода
 * (`visible(name)` по голому имени инструмента ядра).
 */
export function hiddenByOverlap(server: string, tool: string, visible: (bareName: string) => boolean): boolean {
  const replacement = overlapReplacement(server, tool)
  return replacement !== undefined && visible(replacement)
}

/**
 * ARCH7 7.6b (§4.2): читатели filesystem-сервера → единый читатель, только для
 * агента (чат, воркер). Ключ — `<канонический сервер>__<инструмент>`.
 */
const AGENT_READER_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  filesystem__read_text_file: "read_file_range",
  filesystem__read_file: "read_file_range",
})

/** Читатель ядра для `server__tool` (сервер — после разрешения префикса) или undefined. */
export function agentReaderAlias(server: string, tool: string): string | undefined {
  return AGENT_READER_ALIASES[`${canonicalCoreServer(server)}__${tool}`]
}
