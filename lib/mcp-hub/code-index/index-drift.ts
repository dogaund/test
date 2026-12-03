/**
 * ARCH7 §4.3 (этап 7.6b): мера изменения индекса для карты репозитория в <state>.
 * Доля файлов индекса, которые добавлены, удалены или изменили file_sha256, —
 * относительно большего из двух отпечатков (весь индекс, а не только файлы карты).
 */
export function indexChangedShare(previous: ReadonlyMap<string, string>, next: ReadonlyMap<string, string>): number {
  const size = Math.max(previous.size, next.size)
  if (!size) return 0
  let changed = 0
  for (const [file, sha] of previous) if (next.get(file) !== sha) changed++
  for (const file of next.keys()) if (!previous.has(file)) changed++
  return changed / size
}
