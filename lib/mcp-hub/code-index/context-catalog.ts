/**
 * X17 (живой A/B, методика drex-context-controller — bench, не флаг experiments.ts):
 * каталог файлов кодового индекса для внешнего контроллера контекста.
 *
 * Чистые функции поверх уже построенного индекса (таблицы files/edges):
 *  - rankCatalogFiles — предварительный отбор кандидатов: персонализированный
 *    PageRank по графу импортов (repo-rank.ts, тот же, что у repo_map) со
 *    смещением к файлам, названным в задаче или найденным поиском символов
 *    (query-view.search); фокусные — первыми.
 *  - neighborFileIds — соседи выбранных файлов по рёбрам импорта/ссылок
 *    (в обе стороны) для второго прохода контроллера.
 *  - taskSymbolTerms — идентификаторы из текста задачи для поиска символов.
 *
 * Ничего не меняет в индексе и в ходе агента: используется только
 * read-only маршрутом /api/agent/projects/[id]/context-catalog.
 */
import { personalizedPageRank } from "./repo-rank"

export interface CatalogFileRow { fileId: number; relPath: string; lineCount: number }
export interface RankedCatalogFile { relPath: string; lineCount: number; score: number; focused: boolean }

export function rankCatalogFiles(
  files: readonly CatalogFileRow[],
  edges: ReadonlyArray<readonly [number, number]>,
  focusRels: ReadonlySet<string>,
  limit: number,
): RankedCatalogFile[] {
  const focusIds = new Set(files.filter(f => focusRels.has(f.relPath)).map(f => f.fileId))
  const rank = personalizedPageRank(files.map(f => f.fileId), edges, focusIds)
  return files
    .map(f => ({ relPath: f.relPath, lineCount: f.lineCount, score: rank.get(f.fileId) ?? 0, focused: focusIds.has(f.fileId) }))
    .sort((a, b) => Number(b.focused) - Number(a.focused) || b.score - a.score || (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
    .slice(0, Math.max(0, limit))
}

export function neighborFileIds(edges: ReadonlyArray<readonly [number, number]>, selected: ReadonlySet<number>): number[] {
  const out = new Set<number>()
  for (const [a, b] of edges) {
    if (selected.has(a) && !selected.has(b)) out.add(b)
    if (selected.has(b) && !selected.has(a)) out.add(a)
  }
  return [...out].sort((x, y) => x - y)
}

/** Идентификаторы задачи: camelCase/snake_case и последняя часть «модуль.функция» (≥ 4 символов). */
export function taskSymbolTerms(text: string, max = 24): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g)) {
    const parts = m[0].split(".")
    for (const part of parts) {
      if (part.length < 4) continue
      if (/^(?:mjs|cjs|js|ts|tsx|jsx|json|py|md)$/.test(part)) continue
      if (/[a-z][A-Z]/.test(part) || part.includes("_") || parts.length > 1) out.add(part)
    }
    if (out.size >= max) break
  }
  return [...out]
}
