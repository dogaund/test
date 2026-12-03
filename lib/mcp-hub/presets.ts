import type { DescriptionMode, ToolSettings } from "./types"

/**
 * Curated one-line descriptions for well-known tools.
 * Key: "<server>__<tool>". These are what the AI model sees in its context,
 * so they must stay short but keep searchable keywords.
 */
const CURATED_DESCRIPTIONS: Record<string, string> = {
  // filesystem
  filesystem__read_file: "Read ENTIRE file by path. Large file? Use read_file_range (line range) or grep_files (search) instead",
  filesystem__read_text_file:
    "Read ENTIRE text file by path. Large file? Use read_file_range (line range) or grep_files (search) instead",
  filesystem__read_media_file: "Read image/audio file as base64",
  filesystem__read_multiple_files: "Read several SMALL files at once by paths (large files: read_file_range)",
  filesystem__write_file: "Create or overwrite a file with content",
  filesystem__edit_file: "Edit a file: replace text fragments by match",
  filesystem__create_directory: "Create a directory (recursive)",
  filesystem__list_directory: "List files and folders in a directory",
  filesystem__list_directory_with_sizes: "List directory entries with sizes",
  filesystem__directory_tree: "Recursive JSON tree of a directory",
  filesystem__move_file: "Move or rename a file/directory",
  filesystem__search_files: "Search files by NAME pattern recursively (to search CONTENTS use grep_files)",
  filesystem__get_file_info: "File metadata: size, dates, permissions",
  filesystem__list_allowed_directories: "List allowed root directories",
  // git
  git__git_status: "Git: working tree status",
  git__git_diff: "Git: diff against a target ref",
  git__git_diff_unstaged: "Git: unstaged changes diff",
  git__git_diff_staged: "Git: staged changes diff",
  git__git_log: "Git: commit history",
  git__git_add: "Git: stage files",
  git__git_commit: "Git: commit staged changes",
  git__git_reset: "Git: unstage all changes",
  git__git_show: "Git: show a commit's contents",
  git__git_checkout: "Git: switch branch",
  git__git_create_branch: "Git: create a branch",
  git__git_branch: "Git: list branches",
  // context7
  "context7__resolve-library-id": "Find library ID by package name for docs lookup",
  "context7__get-library-docs": "Fetch up-to-date library documentation by ID",
  // chrome-devtools
  "chrome-devtools__navigate_page": "Browser: open a URL in the page",
  "chrome-devtools__take_snapshot": "Browser: accessibility snapshot of the page (elements + uids)",
  "chrome-devtools__take_screenshot": "Browser: screenshot of page or element",
  "chrome-devtools__click": "Browser: click an element by uid",
  "chrome-devtools__fill": "Browser: type text into an input by uid",
  "chrome-devtools__evaluate_script": "Browser: run JavaScript in the page, returns result",
  "chrome-devtools__list_console_messages": "Browser: read console logs and errors",
  // playwright
  playwright__browser_navigate: "Browser: open a URL",
  playwright__browser_snapshot: "Browser: accessibility snapshot of the page",
  playwright__browser_take_screenshot: "Browser: screenshot of page or element",
  playwright__browser_click: "Browser: click an element by ref",
  playwright__browser_type: "Browser: type text into an element by ref",
  playwright__browser_console_messages: "Browser: read console logs and errors",
  playwright__browser_close: "Browser: close the page",
  // serena (LSP)
  serena__get_symbols_overview: "LSP: top-level symbols (classes, functions) of a file",
  serena__find_symbol: "LSP: find symbol by name path, optionally with body",
  serena__find_referencing_symbols: "LSP: find references to a symbol",
  serena__replace_symbol_body: "LSP: replace the body of a symbol",
  serena__insert_after_symbol: "LSP: insert code after a symbol definition",
  serena__insert_before_symbol: "LSP: insert code before a symbol definition",
  serena__search_for_pattern: "Search regex pattern across project files",
  // codebase-memory
  "codebase-memory-mcp__index_repository": "Index a repository into the code knowledge graph",
  "codebase-memory-mcp__get_architecture": "Architecture overview: packages, services, dependencies",
  "codebase-memory-mcp__search_graph": "Search code graph for functions, classes, routes",
  "codebase-memory-mcp__get_code_snippet": "Read source code of a function/class/symbol",
}

/**
 * Compacts a verbose tool description to a single searchable line:
 * first sentence only, markdown/newlines stripped, hard cap on length.
 * Keeps keywords so tool search still finds the tool.
 */
/** Кураторское описание известного инструмента или undefined. */
export function curatedDescription(server: string, tool: string): string | undefined {
  return CURATED_DESCRIPTIONS[`${server}__${tool}`]
}

export function compactDescription(server: string, tool: string, original?: string): string {
  const curated = CURATED_DESCRIPTIONS[`${server}__${tool}`]
  if (curated) return curated
  if (!original) return tool.replaceAll("_", " ")

  let text = original
    .replace(/```[\s\S]*?```/g, " ") // code blocks
    .replace(/^#+\s*/gm, "") // markdown headers
    .replace(/[*_`>#|-]+/g, " ") // markdown punctuation
    .replace(/\s+/g, " ")
    .trim()

  // First sentence (up to . ! ? followed by space/end), else whole text
  const sentenceMatch = text.match(/^.{10,}?[.!?](?=\s|$)/)
  if (sentenceMatch) text = sentenceMatch[0]

  const MAX = 120
  if (text.length > MAX) {
    const cut = text.slice(0, MAX)
    const lastSpace = cut.lastIndexOf(" ")
    text = (lastSpace > 60 ? cut.slice(0, lastSpace) : cut).trimEnd() + "…"
  }
  return text
}

/** Keys that add tokens but carry no information the model needs to CALL a tool. */
const SCHEMA_NOISE_KEYS = new Set(["$schema", "title", "examples", "example", "$comment", "deprecated"])

/** Max length for a single parameter description inside a compacted schema. */
const SCHEMA_DESC_MAX = 100

/**
 * A `default` carries no information for the model when it is the type's
 * zero value: omitting the parameter yields the same behavior. Dropping
 * these saves tokens on schemas that spell out default:false/null/""/[] on
 * every optional field.
 */
function isObviousDefault(value: unknown): boolean {
  if (value === null || value === false || value === "") return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === "object") return Object.keys(value as object).length === 0
  return false
}

/**
 * Recursively compacts a JSON Schema for the model's context:
 * - drops $schema/title/examples/$comment noise keys
 * - shrinks every nested `description` to one short line
 * - deduplicates `enum` values (chrome-devtools ships enums with dozens of entries)
 * - drops obvious `default`s (false/null/""/empty array/object)
 * - keeps everything the model needs to build a valid call:
 *   type, properties, required, enum, items, meaningful defaults, oneOf/anyOf/allOf
 * Parameter descriptions are usually 70–80% of a verbose schema's weight.
 */
export function compactSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const compactValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(compactValue)
    if (value === null || typeof value !== "object") return value

    const obj = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(obj)) {
      if (SCHEMA_NOISE_KEYS.has(key)) continue
      if (key === "default" && isObviousDefault(v)) continue
      if (key === "enum" && Array.isArray(v)) {
        // Dedupe while preserving order; non-primitive members pass through
        const seen = new Set<string>()
        out[key] = v.filter((item) => {
          if (item !== null && typeof item === "object") return true
          const sig = `${typeof item}:${String(item)}`
          if (seen.has(sig)) return false
          seen.add(sig)
          return true
        })
        continue
      }
      if (key === "description" && typeof v === "string") {
        let text = v.replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim()
        const sentence = text.match(/^.{5,}?[.!?](?=\s|$)/)
        if (sentence) text = sentence[0]
        if (text.length > SCHEMA_DESC_MAX) {
          const cut = text.slice(0, SCHEMA_DESC_MAX)
          const lastSpace = cut.lastIndexOf(" ")
          text = (lastSpace > 50 ? cut.slice(0, lastSpace) : cut).trimEnd() + "…"
        }
        if (text) out[key] = text
        continue
      }
      out[key] = compactValue(v)
    }
    return out
  }

  const result = compactValue(schema) as Record<string, unknown>
  // tools/list requires a valid schema object — never return something broken
  if (typeof result.type !== "string") result.type = "object"
  return result
}

/**
 * Строит МИНИМАЛЬНУЮ схему (ТЗ п.5): оставляет только required-параметры,
 * отбрасывая опциональные. На хабах с 50+ инструментами полные схемы (с
 * десятками опциональных полей) — заметный постоянный расход контекста, а
 * большинство вызовов используют только обязательные аргументы. Полный набор
 * параметров агент получает по запросу через search_tools (detail-режим).
 *
 * Работает поверх уже компактной схемы. Если у инструмента нет обязательных
 * параметров или нет properties — возвращает компактную схему как есть
 * (урезать нечего). В описание кладёт подсказку про search_tools, чтобы модель
 * знала о существовании скрытых опциональных полей.
 */
export function minimalSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const compact = compactSchema(schema)
  const props = compact.properties
  const required = compact.required
  if (!props || typeof props !== "object" || !Array.isArray(required) || required.length === 0) {
    return compact
  }
  const allKeys = Object.keys(props as Record<string, unknown>)
  const requiredKeys = required.filter((k): k is string => typeof k === "string")
  const hiddenCount = allKeys.length - requiredKeys.length
  if (hiddenCount <= 0) return compact

  const kept: Record<string, unknown> = {}
  for (const key of requiredKeys) {
    if (key in (props as Record<string, unknown>)) kept[key] = (props as Record<string, unknown>)[key]
  }
  const out: Record<string, unknown> = { ...compact, properties: kept }
  const hint = `[+${hiddenCount} опц. параметр(ов) скрыто — полная схема через search_tools detail:true]`
  const existing = typeof out.description === "string" && out.description ? `${out.description} ` : ""
  out.description = `${existing}${hint}`
  return out
}

/**
 * Curated per-tool result-size limits (characters), applied on top of the
 * global maxResultChars. Snapshot/console tools are routinely the "fattest"
 * responses (a11y trees, log floods) and deserve a tighter cap, while file
 * reads may exceed the global limit — the agent genuinely needs the content.
 * User overrides in ToolSettings.resultLimits always win over these.
 */
export const DEFAULT_TOOL_RESULT_LIMITS: Record<string, Record<string, number>> = {
  "chrome-devtools": {
    take_snapshot: 8_000,
    list_console_messages: 8_000,
    list_network_requests: 8_000,
    // evaluate_script was the biggest uncapped hole: agents used it to dump
    // whole DOM subtrees / file contents. With grep_files/read_file_range
    // available there is no legitimate reason for huge script results.
    evaluate_script: 12_000,
  },
  playwright: {
    browser_snapshot: 8_000,
    browser_console_messages: 8_000,
    browser_network_requests: 8_000,
    browser_evaluate: 12_000,
  },
  // Hub-native tools (grep_files, read_file_range) — see native-tools.ts
  hub: {
    grep_files: 10_000,
    read_file_range: 20_000,
    // ТЗ-c18 v2 (этап A): инструменты кодового индекса — компактные ответы,
    // переполнение уходит в resultStore и дочитывается через read_result.
    code_outline: 10_000,
    code_search: 10_000,
    code_refs: 12_000,
    // Консоль (bash-tool.ts): сборки и тесты легко дают простыни вывода, поэтому
    // ответ режется, а остаток остаётся доступным через recall.
    run_command: 20_000,
  },
  "codebase-memory-mcp": {
    get_architecture: 10_000,
    search_graph: 10_000,
  },
  serena: {
    search_for_pattern: 10_000,
  },
  filesystem: {
    read_file: 40_000,
    read_text_file: 40_000,
    read_multiple_files: 40_000,
  },
}

/**
 * Default argument values injected into tool calls when the caller did NOT
 * provide them (explicit caller args ALWAYS win). Screenshots are the most
 * expensive item after text: a full-quality PNG costs a fixed, large amount
 * of image tokens, while jpeg@60 is visually sufficient for layout checks.
 */
export const DEFAULT_TOOL_ARGS: Record<string, Record<string, Record<string, unknown>>> = {
  "chrome-devtools": {
    take_screenshot: { format: "jpeg", quality: 60 },
    // Статика (шрифты, картинки, стили, js-чанки) — это десятки успешных
    // записей, которые почти никогда не нужны агенту. Явные аргументы побеждают.
    list_network_requests: { resourceTypes: ["document", "xhr", "fetch", "websocket"] },
  },
  playwright: {
    browser_take_screenshot: { type: "jpeg" },
    // info-шум консоли почти никогда не нужен; warning/error — то, что ищет агент
    browser_console_messages: { onlyErrors: true },
  },
}

/**
 * Recommended (most useful) tools per known server — highlighted in the UI
 * and used as preset allowlists. Names are exact tool names of the upstream
 * servers; resolved against the live tool list when a preset is applied.
 */
export const RECOMMENDED_TOOLS: Record<string, string[]> = {
  filesystem: ["read_text_file", "read_file", "write_file", "edit_file", "list_directory", "search_files", "create_directory"],
  git: ["git_status", "git_diff", "git_diff_unstaged", "git_log", "git_add", "git_commit"],
  "chrome-devtools": [
    "navigate_page",
    "take_snapshot",
    "take_screenshot",
    "click",
    "fill",
    "evaluate_script",
    "list_console_messages",
  ],
  playwright: [
    "browser_navigate",
    "browser_snapshot",
    "browser_take_screenshot",
    "browser_click",
    "browser_type",
    "browser_console_messages",
    "browser_close",
  ],
  serena: [
    "get_symbols_overview",
    "find_symbol",
    "find_referencing_symbols",
    "replace_symbol_body",
    "insert_after_symbol",
    "insert_before_symbol",
    "search_for_pattern",
  ],
  context7: ["resolve-library-id", "get-library-docs"],
  "zenith-mcp": ["read_file", "write_file", "search"],
  "codebase-memory-mcp": ["index_repository", "get_architecture", "search_graph", "get_code_snippet"],
  codemod: ["run_codemod"],
}

/** Fallback heuristic: is this tool likely part of the useful core set? */
function isLikelyUseful(toolName: string): boolean {
  return /(^|_)(read|write|edit|list|search|find|navigate|click|snapshot|screenshot|status|diff|log|commit|docs|query)(_|$|-)/i.test(
    toolName,
  )
}

export interface PresetServerRule {
  enabled: boolean
  /**
   * "all" — expose every tool; "recommended" — only RECOMMENDED_TOOLS (resolved
   * at apply time); string[] — точный список инструментов (ТЗ «Источники
   * инструментов» п.1.2a): резолвится против живого списка, неизвестные имена
   * игнорируются и подсвечиваются в UI как «не найдено у сервера».
   */
  tools: "all" | "recommended" | string[]
}

export interface Preset {
  id: string
  name: string
  description: string
  descriptionMode: DescriptionMode
  /** Rule for servers not listed explicitly */
  defaultRule: PresetServerRule
  servers: Record<string, PresetServerRule>
}

export const PRESETS: Preset[] = [
  {
    id: "optimal",
    name: "Оптимальный",
    description:
      "Баланс возможностей и расхода токенов: файлы + git + один браузер + документация. Дубли и тяжёлые серверы выключены.",
    descriptionMode: "compact",
    defaultRule: { enabled: false, tools: "all" },
    servers: {
      filesystem: { enabled: true, tools: "recommended" },
      git: { enabled: true, tools: "recommended" },
      "chrome-devtools": { enabled: true, tools: "recommended" },
      context7: { enabled: true, tools: "all" },
    },
  },
  {
    id: "minimal",
    name: "Минимальный контекст",
    description:
      "Только доступ к файлам (чтение, правка, поиск). Максимальная экономия токенов — для чатов, где нужен лишь код.",
    descriptionMode: "compact",
    defaultRule: { enabled: false, tools: "all" },
    servers: {
      filesystem: { enabled: true, tools: "recommended" },
    },
  },
  {
    id: "ui-debug",
    name: "Отладка UI",
    description:
      "Только файлы + браузер (chrome-devtools). Для сессий отладки интерфейса: git и документация не занимают контекст.",
    descriptionMode: "compact",
    defaultRule: { enabled: false, tools: "all" },
    servers: {
      filesystem: { enabled: true, tools: "recommended" },
      "chrome-devtools": { enabled: true, tools: "recommended" },
    },
  },
  {
    id: "large-project",
    name: "Большой проект",
    description:
      "Как «Оптимальный» + serena (LSP-навигация по символам) + codebase-memory (только запросы к структуре кода; ответы режутся лимитом хаба).",
    descriptionMode: "compact",
    defaultRule: { enabled: false, tools: "all" },
    servers: {
      filesystem: { enabled: true, tools: "recommended" },
      git: { enabled: true, tools: "recommended" },
      "chrome-devtools": { enabled: true, tools: "recommended" },
      context7: { enabled: true, tools: "all" },
      serena: { enabled: true, tools: "recommended" },
      "codebase-memory-mcp": { enabled: true, tools: "recommended" },
    },
  },
]

/**
 * Resolves a preset against live tool lists into concrete config values.
 * If a "recommended" allowlist matches nothing (unknown tool names or the
 * server is offline), falls back to exposing all tools instead of bricking it.
 */
export function resolvePreset(
  preset: Preset,
  liveTools: Record<string, string[]>,
  allServerNames: string[],
): {
  serverEnabled: Record<string, boolean>
  toolSettings: Record<string, ToolSettings>
  /** Имена инструментов из точных списков, не найденные у сервера (дрейф, ТЗ п.1.2a). */
  missingTools: Record<string, string[]>
  /** Серверы из правил пресета, которых больше нет в конфиге (правило пропущено с пометкой). */
  missingServers: string[]
} {
  const serverEnabled: Record<string, boolean> = {}
  const toolSettings: Record<string, ToolSettings> = {}
  const missingTools: Record<string, string[]> = {}
  // Пресет, ссылающийся на удалённый источник, не ломается: правило для
  // несуществующего имени игнорируется с пометкой в UI (ТЗ п.1.2a).
  const missingServers = Object.keys(preset.servers).filter((n) => !allServerNames.includes(n))

  for (const name of allServerNames) {
    const rule = preset.servers[name] ?? preset.defaultRule
    serverEnabled[name] = rule.enabled
    if (!rule.enabled || rule.tools === "all") continue

    const live = liveTools[name] ?? []

    // Точный список (ТЗ п.1.2a): включаем ровно перечисленные инструменты.
    // Неизвестные имена не роняют пресет — возвращаются как missing для подсветки.
    if (Array.isArray(rule.tools)) {
      const wanted = rule.tools
      const found = live.length > 0 ? wanted.filter((t) => live.includes(t)) : wanted
      const missing = live.length > 0 ? wanted.filter((t) => !live.includes(t)) : []
      if (missing.length > 0) missingTools[name] = missing
      // Аллоулист пишем даже пустым: пресет с точным списком обещает
      // «ровно эти инструменты», а не «все» при полном дрейфе имён.
      toolSettings[name] = { enabledTools: found }
      continue
    }

    const recommended = RECOMMENDED_TOOLS[name] ?? []
    let resolved =
      live.length > 0
        ? live.filter((t) => recommended.includes(t) || (recommended.length === 0 && isLikelyUseful(t)))
        : recommended
    // Curated names didn't match the live list (server renamed its tools) —
    // fall back to the heuristic instead of silently exposing EVERY tool.
    if (live.length > 0 && resolved.length === 0) {
      resolved = live.filter(isLikelyUseful)
    }

    if (resolved.length > 0) {
      toolSettings[name] = { enabledTools: resolved }
    }
  }

  return { serverEnabled, toolSettings, missingTools, missingServers }
}
