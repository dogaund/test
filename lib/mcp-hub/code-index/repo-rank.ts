/**
 * ARCH7 §4.3 (этап 7.6): ранжирование файлов карты репозитория по образцу Aider —
 * персонализированный PageRank по графу импортов кодового индекса со смещением
 * к файлам текущего хода. Чистая функция: детерминирована (фиксированное число
 * итераций, сортировка по id), без зависимостей.
 *
 * Ребро a → b — «файл a импортирует/ссылается на b»: вес получает тот, на кого
 * ссылаются. Висячие вершины (без исходящих рёбер) раздают вес по вектору
 * персонализации, как в классической формулировке.
 */
export function personalizedPageRank(
  nodes: readonly number[],
  edges: ReadonlyArray<readonly [number, number]>,
  focus: ReadonlySet<number> = new Set(),
  opts: { damping?: number; iterations?: number } = {},
): Map<number, number> {
  const damping = opts.damping ?? 0.85
  const iterations = opts.iterations ?? 30
  const ids = [...new Set(nodes)].sort((a, b) => a - b)
  const n = ids.length
  const rank = new Map<number, number>()
  if (!n) return rank
  const index = new Map(ids.map((id, i) => [id, i] as const))
  const out: number[][] = ids.map(() => [])
  for (const [from, to] of edges) {
    const a = index.get(from), b = index.get(to)
    if (a === undefined || b === undefined || a === b) continue
    out[a].push(b)
  }
  const focused = ids.filter(id => focus.has(id))
  // Вектор персонализации: фокусные файлы получают весь телепорт (Aider: смещение к файлам чата).
  const personal = new Float64Array(n)
  if (focused.length) for (const id of focused) personal[index.get(id)!] = 1 / focused.length
  else personal.fill(1 / n)
  let current = Float64Array.from(personal)
  for (let step = 0; step < iterations; step++) {
    const next = new Float64Array(n)
    let dangling = 0
    for (let i = 0; i < n; i++) {
      const targets = out[i]
      if (!targets.length) { dangling += current[i]; continue }
      const share = current[i] / targets.length
      for (const t of targets) next[t] += share
    }
    for (let i = 0; i < n; i++) next[i] = (1 - damping) * personal[i] + damping * (next[i] + dangling * personal[i])
    current = next
  }
  ids.forEach((id, i) => rank.set(id, current[i]))
  return rank
}
