import type { ToolInfo } from "./types"

/**
 * Hybrid "lazy loading" of tools (meta-tools pattern, a la Anthropic Tool Search):
 *
 * Instead of exposing ALL tool schemas in tools/list (which the model pays for
 * on EVERY turn), the hub exposes:
 *   1. a small curated "hot core" of the most-used tools with full schemas
 *      (zero extra hops for 80% of calls), and
 *   2. two meta-tools: `search_tools` (find tools by keywords, returns cards
 *      with schemas) and `call_tool` (execute any found tool by name).
 *
 * The long tail of rarely-used tools costs ~0 context until actually needed.
 */

export type AggregatedTool = ToolInfo & { server: string; prefixedName: string }

export interface ExposedTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const META_TOOL_NAMES = new Set(["search_tools", "call_tool"])

/**
 * The "hot core" per server for hybrid mode: only the few most-used tools are
 * exposed directly. Deliberately SMALLER than RECOMMENDED_TOOLS (which is a
 * preset allowlist) — everything else stays reachable via search_tools.
 *
 * ТЗ-4 (аудит c6, идея 1 «дедуп горячего ядра»):
 *  - filesystem: read_file (deprecated-синоним read_text_file в
 *    server-filesystem) убран из прямой выдачи — остаётся доступен через
 *    search_tools/call_tool и прямой вызов (а при выключенной галочке
 *    прозрачно алиасится в read_text_file в manager.callTool);
 *  - edit_file уведён в скрытый каталог при активном нативном apply_patch —
 *    patch-first как в Codex CLI: −схема с вложенным массивом edits в каждом
 *    запросе и меньше Zod-ошибок обёртки. Инструмент остаётся рабочим
 *    (search_tools → call_tool и прямой вызов);
 *  - чтение файла уже покрыто тройкой read_text_file + read_file_range +
 *    grep_files (нативные, всегда в выдаче) — дубль read_file не нужен.
 */
const HYBRID_CORE_TOOLS: Record<string, string[]> = {
  filesystem: ["read_text_file", "write_file", "list_directory"],
  git: ["git_status", "git_diff"],
  "chrome-devtools": ["navigate_page", "take_snapshot"],
  playwright: ["browser_navigate", "browser_snapshot"],
  serena: ["find_symbol", "search_for_pattern"],
  context7: ["resolve-library-id", "get-library-docs"],
  "codebase-memory-mcp": ["search_graph"],
}

/** Известные алиасы серверов (эффективный префикс → каноническое имя). */
const SERVER_PREFIX_ALIASES: Record<string, string> = {
  fs: "filesystem",
  cdt: "chrome-devtools",
  pw: "playwright",
}

/**
 * ТЗ-3 (B4, дефект D-04): инструмент входит в прямую выдачу ядра гибрида?
 * Сопоставляет как каноническое имя сервера (filesystem), так и известные
 * алиасы (fs → filesystem, cdt → chrome-devtools, pw → playwright): раньше
 * HYBRID_CORE_TOOLS["fs"] был undefined и базовые fs-инструменты пропадали
 * из прямой выдачи, если пользователь назвал сервер сразу «fs».
 */
export function isHybridCoreTool(serverName: string, effectivePrefix: string, toolName: string): boolean {
  const byServer = HYBRID_CORE_TOOLS[serverName]
  if (byServer?.includes(toolName)) return true
  const canonical = SERVER_PREFIX_ALIASES[effectivePrefix] ?? SERVER_PREFIX_ALIASES[serverName]
  if (!canonical) return false
  return (HYBRID_CORE_TOOLS[canonical] ?? []).includes(toolName)
}

/**
 * Builds the two meta-tool definitions. The description of search_tools is
 * critical: it must (a) advertise every capability category so the model KNOWS
 * things are findable, and (b) instruct the model to always search before
 * declaring a capability missing — this prevents the classic "lazy loading
 * blindness" failure mode.
 */
export function buildMetaTools(groups: Array<{ server: string; hiddenCount: number }>): ExposedTool[] {
  const categories = groups
    .filter((g) => g.hiddenCount > 0)
    .map((g) => `${g.server} (${g.hiddenCount} more)`)
    .join(", ")

  return [
    {
      name: "search_tools",
      description:
        "Find additional available tools by keywords. ALWAYS search here BEFORE saying a capability is missing — " +
        "many more tools exist than are listed directly. Returns ready-to-call tool cards (exact name, description, input schema) " +
        "for call_tool, including the FULL parameter schema (use this to discover optional params hidden from the main list). " +
        "Pass server=<group> to list ALL tools of one server at once. " +
        "Hidden tools by group: " +
        (categories || "none") +
        ". Example queries: 'move file', 'git commit', 'screenshot', 'console logs', 'library docs'.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords of the needed action, e.g. 'move file'" },
          server: { type: "string", description: "Group name (e.g. 'fs', 'git'): list ALL its tools" },
          limit: { type: "number", description: "Max results (default 5, max 10)" },
          detail: { type: "boolean", description: "Full parameter schemas (default true)" },
        },
        required: [],
      },
    },
    {
      name: "call_tool",
      description:
        "Execute a tool found via search_tools. Pass its exact name and arguments matching its input schema.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Exact tool name copied from a search_tools result card",
          },
          arguments: { type: "object", description: "Arguments object per the tool's input schema" },
        },
        required: ["name"],
      },
    },
  ]
}

/** Formats search results as a compact (minified) text block for the model. */
export function formatSearchResults(results: ExposedTool[], query: string): string {
  if (results.length === 0) {
    return (
      `No tools matched "${query}". Try broader or different keywords ` +
      `(e.g. 'file', 'git', 'browser', 'docs', 'symbol', 'graph').`
    )
  }
  const lines = results.map((r) =>
    JSON.stringify({ name: r.name, description: r.description, inputSchema: r.inputSchema }),
  )
  return `Found ${results.length} tool(s). Call via call_tool {name, arguments}:\n${lines.join("\n")}`
}
