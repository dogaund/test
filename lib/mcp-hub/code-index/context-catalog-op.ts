/**
 * X17 (bench drex-context-controller): операции каталога кодового индекса для
 * внешнего контроллера контекста (маршрут /api/agent/projects/[id]/context-catalog).
 * Только чтение индекса; ход агента, системный промпт и история не меняются.
 *
 *  warm       — построить индекс проекта (обе руки X17 — одинаковый прогрев);
 *  candidates — top-N файлов: PageRank по импортам (repo-rank) со смещением к
 *               файлам из текста задачи и к файлам символов задачи (query-view.search),
 *               у каждого outline (символы/сигнатуры, outline-renderer);
 *  neighbors  — соседи выбранных файлов по рёбрам импорта/ссылок, с outline;
 *  excerpt    — пакет: срезы символов задачи (renderSymbolicExcerpt — сигнатуры
 *               + тела только найденных символов), иначе outline; общий лимит токенов.
 */
import type { CodeIndexService } from "./service"
import { taskSymbolTerms } from "./context-catalog"

export interface ContextCatalogRequest {
  op: "warm" | "candidates" | "neighbors" | "excerpt"
  task?: string
  limit?: number
  paths?: string[]
  tokens?: number
  outlineChars?: number
}

export type TokenEstimator = (text: string) => number

const PATH_IN_TEXT_RE = /[\w@.-]+(?:\/[\w@.-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|py|css|scss|html|md|vue|svelte)\b/g

/** Файлы, на которые указывает задача: явные пути и файлы символов задачи. */
async function taskFocusRels(service: CodeIndexService, task: string, known: ReadonlySet<string>): Promise<string[]> {
  const focus = new Set<string>()
  for (const m of task.match(PATH_IN_TEXT_RE) ?? []) {
    const rel = m.replace(/^\.\//, "")
    if (known.has(rel)) focus.add(rel)
    else for (const k of known) if (k.endsWith(`/${rel}`)) focus.add(k)
  }
  for (const term of taskSymbolTerms(task)) {
    const rows = await service.searchSymbolRows(term, { limit: 8 })
    for (const row of rows) if (row.name === term || row.qualified_name.endsWith(`.${term}`)) focus.add(row.rel_path)
  }
  return [...focus]
}

function outlineOf(service: CodeIndexService, rel: string, maxChars: number): string {
  return service.getOutlineSync(rel, { maxLines: 24, maxChars }) ?? ""
}

export async function contextCatalogOp(service: CodeIndexService, req: ContextCatalogRequest, estimate: TokenEstimator): Promise<Record<string, unknown>> {
  const started = Date.now()
  await service.ensureIndexed()
  const coverage = service.coverage()
  if (req.op === "warm") return { op: "warm", coverage, ms: Date.now() - started }
  const outlineChars = Math.min(2000, Math.max(120, req.outlineChars ?? 500))
  if (req.op === "candidates") {
    const all = await service.catalogFiles({ limit: Number.MAX_SAFE_INTEGER }) ?? []
    const focusRels = await taskFocusRels(service, req.task ?? "", new Set(all.map(f => f.relPath)))
    const ranked = await service.catalogFiles({ focusRels, limit: Math.min(200, Math.max(1, req.limit ?? 80)) }) ?? []
    return {
      op: "candidates", coverage, indexedFiles: all.length, focus: focusRels,
      files: ranked.map(f => ({ path: f.relPath, lines: f.lineCount, score: f.score, focused: f.focused, outline: outlineOf(service, f.relPath, outlineChars) })),
      ms: Date.now() - started,
    }
  }
  if (req.op === "neighbors") {
    const rels = await service.catalogNeighbors(req.paths ?? [], Math.min(100, Math.max(1, req.limit ?? 40))) ?? []
    return { op: "neighbors", coverage, files: rels.map(rel => ({ path: rel, outline: outlineOf(service, rel, outlineChars) })), ms: Date.now() - started }
  }
  // excerpt: срезы символов задачи в пределах общего лимита токенов
  const budget = Math.min(8000, Math.max(200, req.tokens ?? 2000))
  const paths = req.paths ?? []
  const terms = taskSymbolTerms(req.task ?? "")
  const parts: Array<{ path: string; kind: "symbols" | "outline"; text: string; tokens: number }> = []
  let used = 0
  for (let i = 0; i < paths.length && used < budget; i++) {
    const rel = paths[i]
    const share = Math.max(150, Math.floor((budget - used) / (paths.length - i)))
    const ranges: Array<[number, number]> = []
    if (terms.length) {
      for (const term of terms) {
        const rows = await service.searchSymbolRows(term, { path: rel, limit: 10 }).catch(() => [])
        for (const row of rows) if (row.rel_path === rel && (row.name === term || row.qualified_name.endsWith(`.${term}`))) ranges.push([row.start_line, row.end_line])
      }
    }
    let text = ranges.length ? (await service.symbolicFocusedExcerpt(rel, ranges, share)) ?? "" : ""
    let kind: "symbols" | "outline" = "symbols"
    if (!text) { text = outlineOf(service, rel, share * 3); kind = "outline" }
    if (!text) continue
    let tokens = estimate(text)
    if (tokens > share) {
      // жёсткий срез по строкам до доли файла
      const lines = text.split("\n")
      while (lines.length > 1 && estimate(lines.join("\n")) > share) lines.pop()
      text = lines.join("\n")
      tokens = estimate(text)
    }
    if (used + tokens > budget) break
    parts.push({ path: rel, kind, text, tokens })
    used += tokens
  }
  return { op: "excerpt", coverage, budget, tokens: used, parts, ms: Date.now() - started }
}
