/**
 * ARCH7 §4.3 (этап 7.6, эксперимент X3 — методика repo-map-state): карта
 * репозитория в <state> вместо инструмента repo_map в схемах ядра.
 *
 * Карта (персонализированный PageRank по SQLite-индексу, смещение к файлам,
 * названным в задаче) выдаётся ОДИН раз — в первом запросе задачи — и между
 * задачами переиспользуется байт-в-байт, пока индекс не изменился больше чем на
 * 5 %. Мера (7.6b) — доля файлов ВСЕГО индекса, которые добавлены, удалены или
 * изменили sha256 (code-index/index-drift). Если отпечаток индекса недоступен —
 * прежняя мера: доля файлов карты, которых нет в новой версии. Так карта не
 * занимает место в схемах и не ломает кэш префикса на каждом шаге.
 */
import path from "node:path"
import { codeIndexFor } from "../../code-index/service"
import { indexChangedShare } from "../../code-index/index-drift"
import type { CodeIndexSettings } from "../../types"
import { extractPaths } from "./context-engine-worker"

/** Бюджет карты в <state>, токены (≤ 1K по §4.3; <state> ограничен 1 % окна). */
const REPO_MAP_STATE_TOKENS = 800
/** Порог обновления: изменилось больше 5 % индекса (§4.3). */
const REFRESH_SHARE = 0.05

const memo = new Map<string, { text: string; files: Set<string>; digests: ReadonlyMap<string, string> | null }>()

function mapFiles(text: string): Set<string> {
  return new Set(text.match(/[\w@.-]+(?:\/[\w@.-]+)+\.[A-Za-z0-9]+|[\w@.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|css|scss|html|md|vue|svelte)\b/g) ?? [])
}

/** Доля файлов прежней карты, которых нет в новой (запасная мера без отпечатка). */
function changedShare(previous: ReadonlySet<string>, next: ReadonlySet<string>): number {
  if (!previous.size) return next.size ? 1 : 0
  let missing = 0
  for (const file of previous) if (!next.has(file)) missing++
  return missing / previous.size
}

/** Карта для <state> или null (индекс выключен, ещё строится, проект пуст). */
export async function repoMapForState(projectDir: string, settings: CodeIndexSettings, taskText: string): Promise<string | null> {
  if (!settings.enabled) return null
  try {
    const index = codeIndexFor(projectDir, () => settings)
    const previous = memo.get(projectDir)
    if (previous?.digests) {
      await index.ensureIndexed()
      const digests = index.fileDigestsSync()
      if (digests && indexChangedShare(previous.digests, digests) <= REFRESH_SHARE) return previous.text
    }
    const focusPaths = extractPaths(taskText).map(p => path.resolve(projectDir, p))
    const text = await index.getRepoMap({ maxTokens: REPO_MAP_STATE_TOKENS, ...(focusPaths.length ? { focusPaths } : {}) })
    if (!text) return previous?.text ?? null
    const files = mapFiles(text)
    const digests = index.fileDigestsSync()
    if (previous && !previous.digests && changedShare(previous.files, files) <= REFRESH_SHARE) return previous.text
    memo.set(projectDir, { text, files, digests })
    return text
  } catch {
    return null
  }
}
