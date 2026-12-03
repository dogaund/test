/**
 * Гибридный роутер кода: Контур 1 (встроенный индекс Web/Node) + Кооперация
 * Контура 2 (внешние codebase-memory-mcp ~184 МБ и serena ~431 МБ LSP).
 *
 * Правила:
 *  1. По расширению: WEB_NODE_EXT_RE всегда обслуживается встроенным индексом
 *     (Web/Node + .vue/.svelte/.scss/.less/.md/.py); запросы по .go/.rs/.java/...
 *     либо прозрачно проксируются во внешний MCP (если включён), либо возвращают
 *     детерминированную подсказку БЕЗ PreExecutionError.
 *  2. По глубине семантики: рёбра confidence:'heuristic' (динамические вызовы
 *     на нетипизированном объекте) сопровождаются однострочной ремаркой с
 *     приглашением serena__find_referencing_symbols, когда LSP подключён.
 *  3. hybridLazyExternalMcp (default: true): на чистом Web/Node-проекте
 *     внешние серверы не поднимаются и не предлагаются — 0 МБ лишней ОЗУ.
 */
import fs from "node:fs"
import path from "node:path"
import { WEB_NODE_EXT_RE } from "./types"

/**
 * Расширения, которые умеет внешний codebase-memory-mcp. ТЗ-c18 v2 (этап D):
 * .py/.pyi обслуживаются встроенным python-extractor.ts и ЗДЕСЬ не значатся —
 * роутер принимает только Go/Rust/SQL и прочие JVM/C-семейства.
 */
const EXTERNAL_LANG_EXT_RE = /\.(?:go|rs|java|kt|kts|cpp|cc|c|h|hpp|rb|php|swift|scala|cs|cypher|groovy)$/i

/** Имена внешних серверов Контура 2. */
export const EXTERNAL_CODE_MCP = "codebase-memory-mcp"

export interface HybridRouterDecision {
  contour: "builtin" | "external" | "hint"
  /** Сервер внешнего контура для проксирования. */
  externalServer?: string
  /** Детерминированная подсказка без PreExecutionError. */
  message?: string
}

export interface HybridRouterOptions {
  /** Включён ли codebase-memory-mcp в настройках проекта. */
  externalCodeMcpEnabled: boolean
  /** Настройка hybridLazyExternalMcp (default: true). */
  lazyExternalMcp?: boolean
}

/** Маршрутизация запроса по расширению файла/каталога. */
export function routeByExtension(target: string, options: HybridRouterOptions): HybridRouterDecision {
  const ext = path.extname(target).toLowerCase()
  if (!ext || WEB_NODE_EXT_RE.test(target)) return { contour: "builtin" }
  if (EXTERNAL_LANG_EXT_RE.test(ext)) {
    if (options.externalCodeMcpEnabled) {
      // ТЗ-АРХ-4-АУДИТ (P2-02): сообщение ЧЕСТНОЕ — вызов НЕ проксируется
      // (встроенное ядро этот язык не индексирует и не вызывает внешний MCP
      // от имени модели). Модель получает перенаправление на инструменты
      // включённого внешнего анализатора, а не обещание «проксирован».
      return {
        contour: "external",
        externalServer: EXTERNAL_CODE_MCP,
        message: `Встроенный индекс не покрывает ${ext}. Внешний анализатор ${EXTERNAL_CODE_MCP} включён — вызови ЕГО инструменты напрямую (redirect; этот вызов во внешний контур не проксируется). Альтернатива без внешнего сервера: grep_files/read_file_range.`,
      }
    }
    return {
      contour: "hint",
      message:
        `[Встроенный индекс покрывает JS/Node/TS/HTML/CSS; для файлов ${ext} используй grep_files ` +
        `или подключи пресет codebase-memory-mcp]`,
    }
  }
  return { contour: "builtin" }
}

/**
 * Чистый ли Web/Node-проект: в allowedDirectories нет исходников не-веб
 * языков — внешние MCP не нужны (lazyOnDemand, 0 МБ дочерних процессов).
 * Кэш по (root, epoch) — вызывается на старте чата.
 */
const pureWebNodeCache = new Map<string, boolean>()

export function projectIsPureWebNode(projectRoot: string): boolean {
  const cached = pureWebNodeCache.get(projectRoot)
  if (cached !== undefined) return cached
  let result = true
  try {
    const walk = (dir: string, depth: number): void => {
      if (depth > 6 || !result) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (!result) return
        if (entry.isDirectory()) {
          if (["node_modules", ".git", ".next", "dist", "build", "out", ".mcp-hub", ".mcp-hub-cache", "coverage", "venv", ".venv"].includes(entry.name) || entry.name.startsWith(".")) continue
          walk(path.join(dir, entry.name), depth + 1)
        } else if (EXTERNAL_LANG_EXT_RE.test(entry.name)) {
          result = false
          return
        }
      }
    }
    walk(projectRoot, 0)
  } catch {
    result = true
  }
  pureWebNodeCache.set(projectRoot, result)
  return result
}
