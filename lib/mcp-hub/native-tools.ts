import fs from "node:fs/promises"
import type { Stats, Dirent } from "node:fs"
import path from "node:path"
import { isPathAllowed } from "./path-guard"
import type { ExposedTool } from "./meta-tools"
import { APPLY_PATCH_TOOL_NAME, buildApplyPatchTool } from "./apply-patch-tool"
import { READ_FULL_MAX_LINES, READ_WINDOW_DEFAULT } from "./defaults/core-tools"

/**
 * Hub-native tools that close the two biggest token holes of the official
 * filesystem MCP server:
 *
 * 1. `grep_files` — content search (regex) across files with context lines.
 *    The filesystem server's `search_files` only matches file NAMES, which
 *    forces agents to read entire large files just to find one function.
 * 2. `read_file_range` — read an arbitrary line range from the middle of a
 *    file. The filesystem server only supports head/tail, so anything in the
 *    middle required reading the whole file.
 *
 * Together they enable the cheap "grep → read 50 lines" pattern instead of
 * "read the whole 7000-line file". Both run in the hub process (no child
 * server involved) and respect the hub's allowed-directories guard.
 *
 * All filesystem access is ASYNC (fs/promises): a grep over a large tree
 * yields to the event loop between files, so concurrent HTTP requests to the
 * hub keep being served instead of freezing behind readFileSync calls.
 */

/** Имена hub-нативных инструментов (маршрутизация вызовов на callNativeTool).
 * ARCH7 7.2: edit_symbol удалён (P0-03 — правка по строковым границам индекса
 * удаляла соседний код); recall — единый инструмент дочитки (алиас read_result).
 * ARCH7 7.6 (§4.2): code_impact — алиас code_refs(depth: 2) в стадии resolve.
 * ARCH7 7.6b (X4): run_script — только агенту и под методикой script-tools (experiment-tools.ts). */
let nativeToolNames: ReadonlySet<string> | null = null
/** ARCH7 R8+ (в): множество собирается при первом обращении (в списке — импортированное имя apply_patch). */
export const NATIVE_TOOL_NAMES: Pick<ReadonlySet<string>, "has"> = {
  has: (name: string): boolean => (nativeToolNames ??= new Set(["grep_files", "read_file_range", "recall", "rollback_edits", APPLY_PATCH_TOOL_NAME, "code_outline", "code_search", "code_refs", "code_symbol", "phase_checkpoint", "repo_map", "run_script"])).has(name),
}

/**
 * Инструменты гибридного кодового индекса (ТЗ-c18 v2, этап B; ARCH7 §4.2):
 * code_outline / code_search / code_refs(depth) / code_symbol и repo_map
 * (карта уходит из схем агента в <state>, §4.3). code_impact — алиас code_refs.
 */
export const CODE_INDEX_TOOL_NAMES = new Set(["code_outline", "code_search", "code_refs", "code_symbol", "repo_map"])

/** Встроенные инструменты, которые публикуются только агенту (чат, воркер): внешний tools/list прежний (§2.3). */
export const AGENT_ONLY_NATIVE_TOOLS: ReadonlySet<string> = new Set(["code_symbol"])

/** Directories that are never worth scanning and only waste time/tokens. */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "out",
  ".turbo",
  ".cache",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
])

/** Per-file and per-scan safety limits so one call can't hang the hub. */
const MAX_FILE_BYTES = 2 * 1024 * 1024 // skip files > 2 MB
const MAX_FILES_SCANNED = 5_000
const MAX_MATCHES_HARD = 100
const MAX_LINE_LENGTH = 500 // clip pathological minified lines

export function buildNativeTools(): ExposedTool[] {
  return [
    {
      name: "grep_files",
      description:
        "Search file CONTENTS by regex across a directory tree (summary by file + matching lines with context). " +
        "Use this INSTEAD of reading whole files when looking for a function, string or pattern.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory or file to search in" },
          pattern: { type: "string", description: "JavaScript regex, matched per line" },
          filePattern: { type: "string", description: "Filename glob, e.g. '*.{ts,tsx}'" },
          context: { type: "number", description: "Context lines 0-10 (default 2)" },
          ignoreCase: { type: "boolean" },
        },
        required: ["path", "pattern"],
      },
    },
    {
      // ARCH7 §4.2: единственный читатель файлов. Без диапазона — файл целиком,
      // если в нём ≤ 400 строк, иначе скелет (Skeleton Guard); с диапазоном — окно.
      name: "read_file_range",
      description:
        "Read a text file with line numbers: without offset/limit the WHOLE file if it has ≤ 400 lines (larger files return their skeleton first); " +
        "with offset/limit a line window (default 120 lines, max 500). Use after grep_files/code_outline to read only the relevant fragment.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute or project-relative file path" },
          offset: { type: "number", description: "1-based line number to start from" },
          limit: { type: "number", description: "Number of lines to read (default 120, max 500)" },
        },
        required: ["path"],
      },
    },
    {
      name: "repo_map",
      description:
        "Compact cached REPO MAP from the code index: top central modules (weighted in/out degree), " +
        "key exported signatures and folder structure — ~1-2k tokens. Call it ONCE at the start of a task " +
        "to orient in an unfamiliar repository instead of reading files one by one.",
      inputSchema: {
        type: "object",
        properties: {
          maxTokens: { type: "number", description: "Token budget for the map (default 1500, min 200)" },
          focusPath: { type: "string", description: "Optional subdirectory to focus on" },
        },
      },
    },
    {
      name: "recall",
      description:
        "Fetch the CONTINUATION of a previously truncated tool result. When any tool result is cut by the hub, " +
        "the FULL output is saved and its marker gives an id + offset — call this with them to read the rest " +
        "WITHOUT re-running the original tool (no double cost). Reads a character range from the saved result.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Result id copied from the truncation marker" },
          offset: { type: "number", description: "Character offset to start from (from the marker, default 0)" },
          limit: { type: "number", description: "Characters to read (default 20000, max 100000)" },
        },
        required: ["id"],
      },
    },
    {
      name: "rollback_edits",
      description:
        "Undo ALL file edits made by a delegated task, restoring every touched file to the exact bytes it had " +
        "before the task's first write. Use it when the task's fileEdits report shows changes you did not want. " +
        "Idempotent: calling it twice reports 'already rolled back' instead of clobbering later manual edits. " +
        "Works only while the task is still in the pool (snapshots live as long as the task).",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "Task id from the delegate response (rollback.args.taskId)" },
        },
        required: ["taskId"],
      },
    },
    // ТЗ-3 (B11): нативный apply_patch — группировка SYSTEM, включён по умолчанию.
    buildApplyPatchTool(),
    // ТЗ-c22 (E-04): явная фиксация границы фазы агентом («Разведка →
    // Реализация», «Этап 1 → Этап 2»). Перехватывается сессией: пересборка
    // контекста в State Card + Edit Ledger применяется на границе следующего
    // хода (гейты окупаемости), вытесненное остаётся доступно recall.
    {
      name: "phase_checkpoint",
      description:
        "Fix a PHASE BOUNDARY: call it when the current sub-task/phase is logically complete and the next user message " +
        "starts a new one. The hub will rebuild the context into a compact State Card + Edit Ledger (1.5–3k tokens) at the next " +
        "turn boundary — your edit history (paths + symbols), verified facts and open tasks survive; raw exploration and old logs " +
        "go to the archive, still reachable via recall. Use it after long research phases or before starting a new " +
        "feature stage; do NOT call it mid-edit.",
      inputSchema: {
        type: "object",
        properties: {
          summary: { type: "string", description: "1–4 sentences: what this phase achieved (goes into the State Card)" },
          nextPhaseGoal: { type: "string", description: "What the next phase is about (optional)" },
        },
      },
    },
    // ARCH7 7.2: edit_symbol удалён (P0-03). Штатный путь правок: code_outline/
    // code_refs + read_file_range + apply_patch.
    // ТЗ «Гибридный кодовый индекс»: символьная навигация по JS/Node/TS/HTML/CSS
    // (включая композитные однофайловые .html) за 0 МБ дочерних процессов.
    // Схемы и описания СТРОГО идентичны в режимах Quality и Economy (ТЗ-12 п.1.1).
    {
      name: "code_outline",
      description:
        "Code skeleton of a file (JS/TS, HTML with inline script/style, CSS, Vue/Svelte, Python, Markdown) or a folder architecture overview " +
        "(~150-350 tokens instead of reading a 900+ line file). Use it FIRST, then code_refs for bodies and links.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "File or directory path" },
          maxDepth: { type: "number", description: "Directory mode: depth 1..6 (default 3)" },
        },
        required: ["path"],
      },
    },
    {
      name: "code_search",
      description:
        "Search indexed code symbols (functions, classes, css rules, DOM ids, http routes, python defs, md sections) by name fragment across the project. Returns path:line + signature.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Symbol name or fragment (submitOrder, promo-drawer, --brand, POST /api/pay)" },
          path: { type: "string", description: "Optional subdirectory filter" },
          kind: { type: "string", description: "Optional kind: function|class|method|css_rule|html_element|http_route|..." },
        },
        required: ["query"],
      },
    },
    {
      name: "code_refs",
      description:
        "EXACT body of one symbol PLUS its references and impact graph (callers incl. onclick= in HTML, importers, css rules affecting #id/.class, frontend calls of a route). " +
        "{symbol} — global lookup, {path, symbol} — in a known file, {target} — '#modal', '.active', '--brand', 'POST /api/pay', {path} — file import graph.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          symbol: { type: "string", description: "Name, qualified name (Cart.submitOrder) or symbol_id" },
          target: { type: "string", description: "Cross-language key instead of symbol" },
          depth: { type: "number", description: "Graph depth 1..3 (default 2 = impact of a change)" },
        },
      },
    },
    // ARCH7 §4.2 (строка «Чтение»): точное тело одного символа — пара к единому читателю.
    {
      name: "code_symbol",
      description: "EXACT body of one symbol in a known file (function, class, method, css rule) with line numbers and its direct links.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute or project-relative file path" },
          symbol: { type: "string", description: "Symbol name or qualified name (Cart.submitOrder)" },
        },
        required: ["path", "symbol"],
      },
    },
  ]
}

/** Converts a glob-like filename filter ('*.ts', '*.{ts,tsx}') to a RegExp. */
function globToRegex(glob: string): RegExp {
  let out = ""
  let i = 0
  while (i < glob.length) {
    const ch = glob[i]
    if (ch === "*") out += ".*"
    else if (ch === "?") out += "."
    else if (ch === "{") {
      const end = glob.indexOf("}", i)
      if (end === -1) {
        out += "\\{"
      } else {
        const alts = glob
          .slice(i + 1, end)
          .split(",")
          .map((a) => a.trim().replace(/[.+^$()|[\]\\]/g, "\\$&"))
        out += `(?:${alts.join("|")})`
        i = end
      }
    } else out += ch.replace(/[.+^$()|[\]\\]/g, "\\$&")
    i++
  }
  return new RegExp(`^${out}$`, "i")
}

/** Cheap binary sniff: NUL byte in the first 1 KB means "not text, skip". */
function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 1024)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

function clipLine(line: string): string {
  return line.length > MAX_LINE_LENGTH ? line.slice(0, MAX_LINE_LENGTH) + "…" : line
}

export type GrepArgs = {
  path: string
  pattern: string
  filePattern?: string
  context?: number
  maxResults?: number
  ignoreCase?: boolean
}

/**
 * ARCH7 7.6b (X10, методика structural-grep): структурный поиск — режим grep_files
 * `mode: "ast"`. Сопоставитель строит structural-grep.ts (typescript, только TS/JS);
 * файлы других языков пропускаются и считаются (честный отказ с подсказкой regex).
 */
export interface StructuralMatcher {
  readonly label: string
  accepts(fileName: string): boolean
  /** Номера строк (с 1) начала совпадений шаблона в тексте файла. */
  matchFile(text: string, fileName: string): number[]
}

export async function grepFiles(rawArgs: Record<string, unknown>, allowedDirectories: string[], baseDir?: string, structural?: StructuralMatcher): Promise<string> {
  // Сырые аргументы модели: поля проверяются по одному ниже (type-литерал совместим с Record).
  const args = rawArgs as GrepArgs
  if (typeof args.path !== "string" || !args.path) throw new Error('grep_files: требуется параметр "path"')
  if (typeof args.pattern !== "string" || !args.pattern) throw new Error('grep_files: требуется параметр "pattern"')

  // ТЗ-4 (аудит c6, N-01): относительные пути — от каталога проекта чата.
  const root = path.resolve(baseDir ?? process.cwd(), args.path)
  if (allowedDirectories.length > 0 && !isPathAllowed(root, allowedDirectories)) {
    throw new Error(`Доступ запрещён: путь "${args.path}" вне разрешённых директорий`)
  }

  let rootStat: Stats
  try {
    rootStat = await fs.stat(root)
  } catch {
    throw new Error(`Путь не существует: ${root}`)
  }

  let re: RegExp | null = null
  if (!structural) {
    try {
      re = new RegExp(args.pattern, args.ignoreCase ? "i" : "")
    } catch (err) {
      throw new Error(`grep_files: некорректное регулярное выражение: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const fileFilter = args.filePattern ? globToRegex(args.filePattern) : null
  const contextLines = Math.max(0, Math.min(Math.floor(args.context ?? 2), 10))
  const maxResults = Math.max(1, Math.min(Math.floor(args.maxResults ?? 30), MAX_MATCHES_HARD))

  const out: string[] = []
  let matches = 0
  let filesScanned = 0
  let truncated = false
  let otherLanguage = 0

  const scanFile = async (filePath: string) => {
    if (matches >= maxResults) return
    if (structural && !structural.accepts(filePath)) { otherLanguage++; return }
    let stat: Stats
    try {
      stat = await fs.stat(filePath)
    } catch {
      return
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return
    if (++filesScanned > MAX_FILES_SCANNED) {
      truncated = true
      return
    }
    let buf: Buffer
    try {
      buf = await fs.readFile(filePath)
    } catch {
      return
    }
    if (looksBinary(buf)) return

    const text = buf.toString("utf8")
    const lines = text.split("\n")
    const hits = structural ? new Set(structural.matchFile(text, filePath).map(line => line - 1)) : null
    for (let i = 0; i < lines.length; i++) {
      if (matches >= maxResults) {
        truncated = true
        return
      }
      if (hits ? !hits.has(i) : !re!.test(lines[i])) continue
      matches++
      const from = Math.max(0, i - contextLines)
      const to = Math.min(lines.length - 1, i + contextLines)
      const block: string[] = [`${filePath}:${i + 1}`]
      for (let k = from; k <= to; k++) {
        block.push(`${String(k + 1).padStart(5)}${k === i ? ":" : " "} ${clipLine(lines[k])}`)
      }
      out.push(block.join("\n"))
      // Don't re-report lines already shown as context for THIS match
      i = to
    }
  }

  const walk = async (dir: string) => {
    if (matches >= maxResults || filesScanned > MAX_FILES_SCANNED) return
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (matches >= maxResults || filesScanned > MAX_FILES_SCANNED) return
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue
        await walk(full)
      } else if (entry.isFile()) {
        if (fileFilter && !fileFilter.test(entry.name)) continue
        await scanFile(full)
      }
    }
  }

  if (rootStat.isFile()) await scanFile(root)
  else await walk(root)

  // X10: файлы других языков структурный поиск не разбирает — честный отказ с подсказкой.
  const skipped = structural && otherLanguage ? `\n\n[Пропущено файлов других языков: ${otherLanguage} — структурный поиск разбирает только TS/JS; для них повторите grep_files без mode (regex).]` : ""
  if (out.length === 0) {
    return `${structural ? `Совпадений (${structural.label})` : `Совпадений по /${args.pattern}/`} не найдено (просмотрено файлов: ${filesScanned}).${skipped}`
  }
  const header = `Найдено совпадений${structural ? ` (${structural.label})` : ""}: ${matches}${truncated ? ` (показаны первые ${maxResults}, уточните pattern/filePattern)` : ""}`
  return `${header}\n\n${out.join("\n\n")}${skipped}`
}

export type ReadRangeArgs = {
  path: string
  offset?: number
  limit?: number
  /** Последние N строк (алиас fs__read_text_file {tail}); в схеме не публикуется. */
  tail?: number
}

/**
 * ARCH7 §4.2: поведение единого читателя без диапазона. `whole` — файл целиком
 * (внешний клиент §2.3, или кодовый индекс включён: крупный файл перехватил
 * Skeleton Guard водителя, повтор отдаёт текст); `window` — до 400 строк целиком,
 * крупнее — первое окно с подсказкой (агент без кодового индекса — скелета нет).
 */
export interface ReadRangeOptions {
  fullRead?: "whole" | "window"
  /** Окно по умолчанию при offset без limit и при обрезке крупного файла (120; X5 — 200). */
  window?: number
}

export async function readFileRange(rawArgs: Record<string, unknown>, allowedDirectories: string[], baseDir?: string, opts: ReadRangeOptions = {}): Promise<string> {
  // Сырые аргументы модели: поля проверяются по одному ниже (type-литерал совместим с Record).
  const args = rawArgs as ReadRangeArgs
  if (typeof args.path !== "string" || !args.path) throw new Error('read_file_range: требуется параметр "path"')

  // ТЗ-4 (аудит c6, N-01): относительные пути — от каталога проекта чата.
  const filePath = path.resolve(baseDir ?? process.cwd(), args.path)
  if (allowedDirectories.length > 0 && !isPathAllowed(filePath, allowedDirectories)) {
    throw new Error(`Доступ запрещён: путь "${args.path}" вне разрешённых директорий`)
  }
  let stat: Stats
  try {
    stat = await fs.stat(filePath)
  } catch {
    throw new Error(`Файл не существует: ${filePath}`)
  }
  if (!stat.isFile()) throw new Error(`Не файл: ${filePath}`)
  if (stat.size > 20 * 1024 * 1024) throw new Error(`Файл слишком большой (${Math.round(stat.size / 1024 / 1024)} МБ)`)

  const buf = await fs.readFile(filePath)
  if (looksBinary(buf)) throw new Error(`Бинарный файл: ${filePath} — read_file_range работает только с текстом`)

  const lines = buf.toString("utf8").split("\n")
  const window = Math.max(1, Math.min(Math.floor(opts.window ?? READ_WINDOW_DEFAULT), 500))
  const ranged = typeof args.offset === "number" || typeof args.limit === "number"
  const tail = typeof args.tail === "number" && args.tail > 0 ? Math.floor(args.tail) : 0
  // Без диапазона: файл целиком (≤ 400 строк или режим whole), иначе — первое окно.
  const whole = !ranged && !tail && (lines.length <= READ_FULL_MAX_LINES || opts.fullRead !== "window")
  const offset = tail && !ranged ? Math.max(1, lines.length - tail + 1) : Math.max(1, Math.floor(args.offset ?? 1))
  const limit = whole ? lines.length : tail && !ranged ? tail : Math.max(1, Math.min(Math.floor(args.limit ?? window), 500))
  const from = offset - 1
  if (from >= lines.length) {
    throw new Error(`offset=${offset} за пределами файла (${lines.length} строк)`)
  }
  const to = Math.min(from + limit, lines.length)

  const body = lines
    .slice(from, to)
    .map((line, idx) => `${String(from + idx + 1).padStart(5)}  ${clipLine(line)}`)
    .join("\n")
  const footer =
    to < lines.length
      ? !ranged && !tail
        ? `\n\n[Файл длиннее ${READ_FULL_MAX_LINES} строк: показаны строки ${offset}–${to} из ${lines.length}. Структура — code_outline {path}; продолжение — offset=${to + 1}]`
        : `\n\n[Показаны строки ${offset}–${to} из ${lines.length}. Продолжение: offset=${to + 1}]`
      : `\n\n[Показаны строки ${offset}–${to}, конец файла (${lines.length} строк)]`
  return body + footer
}
