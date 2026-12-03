/**
 * ARCH7 §5.1: разбор результата dependency-cruiser (чистая функция, без импортов —
 * её же исполняет негативный контроль обёртки).
 *
 * Вход:
 *  - cruise   — JSON-результат `depcruise --output-type json` (modules + summary);
 *  - baseline — рёбра известных циклов "a -> b" (scripts/guards/baselines/import-cycles.json);
 *  - r25      — граф рёбер времени выполнения из гарда R25 (Map module → targets) или null;
 *  - libFiles — модули lib/** (*.ts, *.tsx), которые обязаны быть в графе.
 *
 * Нарушение (errors):
 *  1. правило слоёв dependency-cruiser с severity error;
 *  2. ребро цикла (правило no-circular или компонента сильной связности,
 *     посчитанная здесь по статическим рёбрам), которого нет в baseline;
 *  3. расхождение графов dependency-cruiser и R25 — один из инструментов
 *     неверно разрешает импорт (алиас "@/", расширение, реэкспорт);
 *  4. модуль lib/** не попал в граф dependency-cruiser.
 * Предупреждение (warnings): рёбра baseline, которые больше не в цикле.
 */
const CODE = /^lib\/.*\.(?:ts|tsx|mts)$/

function cycleEdges(graph) {
  let index = 0
  const idx = new Map(), low = new Map(), onStack = new Set(), stack = [], comps = []
  for (const v0 of graph.keys()) {
    if (idx.has(v0)) continue
    const work = [[v0, 0]]
    idx.set(v0, index); low.set(v0, index); index++; stack.push(v0); onStack.add(v0)
    while (work.length) {
      const frame = work[work.length - 1]
      const [v, i] = frame
      const succ = graph.get(v) ?? []
      if (i < succ.length) {
        frame[1]++
        const w = succ[i]
        if (!graph.has(w)) continue
        if (!idx.has(w)) { idx.set(w, index); low.set(w, index); index++; stack.push(w); onStack.add(w); work.push([w, 0]) }
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)))
      } else {
        work.pop()
        if (work.length) { const parent = work[work.length - 1][0]; low.set(parent, Math.min(low.get(parent), low.get(v))) }
        if (low.get(v) === idx.get(v)) {
          const comp = new Set()
          let w
          do { w = stack.pop(); onStack.delete(w); comp.add(w) } while (w !== v)
          if (comp.size > 1 || (graph.get(v) ?? []).includes(v)) comps.push(comp)
        }
      }
    }
  }
  const edges = new Set()
  for (const comp of comps) for (const v of comp) for (const w of graph.get(v) ?? []) if (comp.has(w)) edges.add(`${v} -> ${w}`)
  return edges
}

export function analyzeCruise({ cruise, baseline, r25, libFiles }) {
  const errors = []
  const warnings = []
  const known = new Set(baseline)

  /* граф dependency-cruiser: статические рёбра lib → lib */
  const graph = new Map()
  for (const mod of cruise.modules ?? []) {
    if (!CODE.test(mod.source)) continue
    const targets = new Set()
    for (const dep of mod.dependencies ?? []) {
      if (dep.couldNotResolve || dep.dynamic || (dep.dependencyTypes ?? []).includes("dynamic-import")) continue
      if (CODE.test(dep.resolved ?? "")) targets.add(dep.resolved)
    }
    graph.set(mod.source, [...targets].sort())
  }

  /* 4. полнота */
  const missing = libFiles.filter(file => !graph.has(file))
  for (const file of missing.slice(0, 20)) errors.push(`[depcruise:coverage] ${file}: модуль lib/** отсутствует в графе dependency-cruiser`)
  if (missing.length > 20) errors.push(`[depcruise:coverage] … и ещё ${missing.length - 20}`)

  /* 1–2. нарушения правил */
  for (const v of cruise.summary?.violations ?? []) {
    const rule = v.rule?.name ?? "unnamed"
    if (v.rule?.severity !== "error") continue
    if (v.type === "cycle" || rule === "no-circular") {
      const edge = `${v.from} -> ${v.to}`
      if (!known.has(edge)) errors.push(`[depcruise:no-circular] ${edge}: новое ребро цикла (путь: ${(v.cycle ?? []).map(c => c.name ?? c).join(" → ")})`)
    } else {
      errors.push(`[depcruise:${rule}] ${v.from}${v.to ? ` → ${v.to}` : ""}${v.via?.length ? ` (через ${v.via.map(x => x.name ?? x).join(" → ")})` : ""}`)
    }
  }
  const sccEdges = cycleEdges(graph)
  for (const edge of [...sccEdges].sort()) if (!known.has(edge)) errors.push(`[depcruise:no-circular] ${edge}: ребро в компоненте сильной связности, нет в baseline`)
  const stale = [...known].filter(edge => !sccEdges.has(edge))
  if (stale.length) warnings.push(`[depcruise:no-circular] ${stale.length} рёбер baseline больше не в цикле — сократите scripts/guards/baselines/import-cycles.json`)

  /* 3. сверка с R25 */
  if (r25) {
    const flat = g => { const s = new Set(); for (const [a, ts] of g) if (CODE.test(a)) for (const b of ts) if (CODE.test(b)) s.add(`${a} -> ${b}`); return s }
    const dc = flat(graph), own = flat(r25)
    const onlyDc = [...dc].filter(e => !own.has(e)).sort()
    const onlyOwn = [...own].filter(e => !dc.has(e)).sort()
    for (const e of onlyDc.slice(0, 20)) errors.push(`[depcruise:graph-mismatch] ${e}: ребро есть у dependency-cruiser, нет у R25`)
    for (const e of onlyOwn.slice(0, 20)) errors.push(`[depcruise:graph-mismatch] ${e}: ребро есть у R25, нет у dependency-cruiser (не разрешён импорт?)`)
    const extra = onlyDc.length + onlyOwn.length - Math.min(onlyDc.length, 20) - Math.min(onlyOwn.length, 20)
    if (extra > 0) errors.push(`[depcruise:graph-mismatch] … и ещё ${extra}`)
  }

  return { errors, warnings, stats: { modules: graph.size, edges: [...graph.values()].reduce((n, t) => n + t.length, 0), cycleEdges: sccEdges.size } }
}
