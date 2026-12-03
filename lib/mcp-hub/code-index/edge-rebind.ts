/**
 * ARCH5 §3.5: перепривязка рёбер code-graph по target_key (полный и
 * инкрементальный режимы, аудит c22 P1-9 / ТЗ-c22 B-05 / B-09a) —
 * вынесена из schema.ts (DDL, миграции, commitFileGraph остаются там).
 * IN-списки режутся чанками ≤ REBIND_CHUNK_SIZE (фикс A-10.2).
 */
import type Database from "better-sqlite3"
import type { ParsedFileGraph } from "./types"
import { fileEdgeKey, fileEdgeKeyBody } from "./canonical"

/**
 * Максимальный размер IN-списка перепривязки (фикс A-10.2: чанкинг 500).
 * Аудит тестов ARCH4 (§4): переопределяется маленьким значением в
 * обязательном прогоне тестов (env MCP_HUB_CODE_INDEX_REBIND_CHUNK),
 * полномасштабные фикстуры — в stress-профиле.
 */
const envRebindChunk = Number.parseInt(process.env.MCP_HUB_CODE_INDEX_REBIND_CHUNK ?? "", 10)
export const REBIND_CHUNK_SIZE = Number.isSafeInteger(envRebindChunk) && envRebindChunk > 0 ? envRebindChunk : 500

/** Разбиение массива на чанки ≤ size (фикс A-10.2: IN-списки ≤ 500). */
export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) return items.length ? [[...items]] : []
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * Перепривязка рёбер по target_key после правки одного файла: соседям
 * (styles.css, app.js) не нужен перепарсинг — их цели ищутся по каноническим
 * ключам global:/dom:/css:/css_var:/route:/file:.
 *
 * ТЗ-c22 (B-05): перед привязкой выполняется нормализация висячих ссылок —
 * раньше рёбра с УЖЕ проставленным to_symbol_id никогда не перепривязывались
 * (`WHERE to_symbol_id IS NULL` их не видел): после пересоздания файла
 * (новый file_id) или сдвига ординала символа (новый symbol_id) ссылки
 * навсегда оставались висячими, и importedByOf/in_degree теряли связи
 * после первой же правки целевого файла.
 *
 * ТЗ-c22 (B-09a): резолв global:<name> стал import-aware — прямые импорты
 * файла-источника имеют приоритет перед глобальной картой first-wins
 * (раньше все CALLS к global:render в проекте привязывались к случайному
 * первому экспорту `render` по алфавиту таблицы symbols).
 */
export function rebindEdges(db: Database.Database, scope?: { graphs?: ParsedFileGraph[]; deletedPaths?: string[] }): void {
  // Аудит c22 (P1-9): ИНКРЕМЕНТАЛЬНЫЙ режим для точечной правки — вместо
  // трёх UPDATE ... NOT IN по всей БД и полных карт экспортов. Висячие
  // ссылки теперь чистятся в commitFileGraph (по индексам), а перепривязке
  // подлежат только: (а) свежие рёбра изменённых файлов, (б) рёбра других
  // файлов с target_key изменённых путей (file:) или их экспортов (global:).
  if (scope && ((scope.graphs?.length ?? 0) > 0 || (scope.deletedPaths?.length ?? 0) > 0)) {
    rebindEdgesScoped(db, scope.graphs ?? [], scope.deletedPaths ?? [])
    return
  }
  const exported = db.prepare(
    "SELECT symbol_id, file_id, name FROM symbols WHERE exported = 1 AND kind IN ('function','class','variable','cjs_export','web_component')",
  ).all() as Array<{ symbol_id: string; file_id: number; name: string }>
  const byFileAndName = new Map<number, Map<string, string>>()
  const globalCandidates = new Map<string, Array<{ symbolId: string; fileId: number }>>()
  for (const row of exported) {
    const perFile = byFileAndName.get(row.file_id) ?? new Map<string, string>()
    if (!perFile.has(row.name)) perFile.set(row.name, row.symbol_id)
    byFileAndName.set(row.file_id, perFile)
    const list = globalCandidates.get(row.name) ?? []
    list.push({ symbolId: row.symbol_id, fileId: row.file_id })
    globalCandidates.set(row.name, list)
  }

  const special = db.prepare(
    "SELECT symbol_id, kind, name FROM symbols WHERE kind IN ('html_element','html_form','css_var','http_route','web_component','css_rule')",
  ).all() as Array<{ symbol_id: string; kind: string; name: string }>
  const byDom = new Map<string, string>()
  const byCssVar = new Map<string, string>()
  const byRoute = new Map<string, string>()
  const byTag = new Map<string, string>()
  const byCssRule = new Map<string, string>()
  for (const row of special) {
    if (row.kind === "html_element" || row.kind === "html_form") {
      if (!byDom.has(row.name)) byDom.set(row.name, row.symbol_id)
    } else if (row.kind === "css_var") {
      if (!byCssVar.has(row.name)) byCssVar.set(row.name, row.symbol_id)
    } else if (row.kind === "http_route") {
      if (!byRoute.has(row.name)) byRoute.set(row.name, row.symbol_id)
    } else if (row.kind === "web_component") {
      if (!byTag.has(row.name)) byTag.set(row.name, row.symbol_id)
    } else if (row.kind === "css_rule") {
      if (!byCssRule.has(row.name)) byCssRule.set(row.name, row.symbol_id)
    }
  }

  const byFile = new Map<string, string>()
  const fileRelById = new Map<number, string>()
  for (const row of db.prepare("SELECT file_id, abs_path, rel_path FROM files").all() as Array<{ file_id: number; abs_path: string; rel_path: string }>) {
    byFile.set(fileEdgeKeyBody(row.abs_path), String(row.file_id))
    fileRelById.set(row.file_id, row.rel_path)
  }

  const updateEdge = db.prepare("UPDATE edges SET to_symbol_id = ?, to_file_id = (SELECT file_id FROM symbols WHERE symbol_id = ?) WHERE edge_id = ?")
  const updateEdgeHeuristic = db.prepare("UPDATE edges SET to_symbol_id = ?, to_file_id = (SELECT file_id FROM symbols WHERE symbol_id = ?), confidence = 'heuristic' WHERE edge_id = ?")
  const updateFileEdge = db.prepare("UPDATE edges SET to_file_id = ? WHERE edge_id = ?")
  const tx = db.transaction(() => {
    // --- ТЗ-c22 (B-05): нормализация висячих ссылок ---
    // 1. Обнуляем висячие to_symbol_id (целевой символ удалён или сменил symbol_id).
    db.prepare(`
      UPDATE edges
      SET to_symbol_id = NULL, to_file_id = NULL
      WHERE to_symbol_id IS NOT NULL
        AND to_symbol_id NOT IN (SELECT symbol_id FROM symbols)
    `).run()
    // 2. Синхронизируем to_file_id для живых символьных рёбер (целевой файл
    //    пересоздан с новым file_id, а symbol_id сохранился).
    db.prepare(`
      UPDATE edges
      SET to_file_id = (SELECT s.file_id FROM symbols s WHERE s.symbol_id = edges.to_symbol_id)
      WHERE to_symbol_id IS NOT NULL
        AND (to_file_id IS NULL OR to_file_id != (SELECT s.file_id FROM symbols s WHERE s.symbol_id = edges.to_symbol_id))
    `).run()
    // 3. Обнуляем висячие to_file_id для файловых рёбер (file:...), где целевой
    //    файл пересоздан или удалён.
    db.prepare(`
      UPDATE edges
      SET to_file_id = NULL
      WHERE to_symbol_id IS NULL
        AND to_file_id IS NOT NULL
        AND to_file_id NOT IN (SELECT file_id FROM files)
    `).run()

    // --- Проход 1 (файловые рёбра file:) ---
    const filePending = db.prepare(
      "SELECT edge_id, target_key FROM edges WHERE to_file_id IS NULL AND target_key LIKE 'file:%'",
    ).all() as Array<{ edge_id: number; target_key: string }>
    for (const row of filePending) {
      // B-05/аудит тестов ARCH4 (§2): тело ключа — по правилу регистра ФС
      // (на Linux точный регистр, на Windows/macOS — нижний).
      const target = byFile.get(fileEdgeKeyBody(row.target_key.slice("file:".length)))
      if (target) updateFileEdge.run(target, row.edge_id)
    }

    // --- Карты импортов для import-aware резолва global: (B-09a) ---
    const importsByFile = new Map<number, Set<number>>()
    const reexportsByFile = new Map<number, Set<number>>()
    for (const row of db.prepare(
      "SELECT from_file_id, to_file_id, edge_kind FROM edges WHERE to_file_id IS NOT NULL AND edge_kind IN ('IMPORTS','REEXPORTS','HTML_LINKS_SCRIPT')",
    ).all() as Array<{ from_file_id: number; to_file_id: number; edge_kind: string }>) {
      if (row.edge_kind === "REEXPORTS") {
        const reBucket = reexportsByFile.get(row.from_file_id) ?? new Set<number>()
        reBucket.add(row.to_file_id)
        reexportsByFile.set(row.from_file_id, reBucket)
      }
      const bucket = importsByFile.get(row.from_file_id) ?? new Set<number>()
      bucket.add(row.to_file_id)
      importsByFile.set(row.from_file_id, bucket)
    }

    // --- Проход 2 (символьные рёбра) ---
    const symbolPending = db.prepare(
      "SELECT edge_id, from_file_id, target_key FROM edges WHERE to_symbol_id IS NULL AND (target_key LIKE 'global:%' OR target_key LIKE 'dom:%' OR target_key LIKE 'css_var:%' OR target_key LIKE 'route:%' OR target_key LIKE 'tag:%')",
    ).all() as Array<{ edge_id: number; from_file_id: number; target_key: string }>
    for (const row of symbolPending) {
      const key = row.target_key
      if (key.startsWith("global:")) {
        const name = key.slice("global:".length)
        const baseName = name.split(".")[0]
        let target: string | undefined
        let heuristic = false
        // Приоритет 1: прямые импорты файла-источника (импорт-граф уже
        // актуален после Прохода 1).
        for (const impFileId of importsByFile.get(row.from_file_id) ?? []) {
          const perFile = byFileAndName.get(impFileId)
          target = perFile?.get(name) ?? perFile?.get(baseName)
          if (target) break
        }
        // Приоритет 2: 1-hop реэкспорты из импортированных barrel-файлов.
        if (!target) {
          for (const impFileId of importsByFile.get(row.from_file_id) ?? []) {
            for (const reFileId of reexportsByFile.get(impFileId) ?? []) {
              const perFile = byFileAndName.get(reFileId)
              target = perFile?.get(name) ?? perFile?.get(baseName)
              if (target) break
            }
            if (target) break
          }
        }
        // Приоритет 3: глобальный fallback с честной маркировкой
        // неоднозначности (confidence='heuristic' — code_refs предупредит).
        if (!target) {
          const candidates = globalCandidates.get(name) ?? globalCandidates.get(baseName)
          if (candidates?.length === 1) {
            target = candidates[0].symbolId
          } else if (candidates && candidates.length > 1) {
            const fromRel = fileRelById.get(row.from_file_id)
            let best = candidates[0]
            let bestScore = -1
            if (fromRel) {
              for (const candidate of candidates) {
                const rel = fileRelById.get(candidate.fileId) ?? ""
                let common = 0
                const minLen = Math.min(rel.length, fromRel.length)
                while (common < minLen && rel[common] === fromRel[common]) common++
                if (common > bestScore) { bestScore = common; best = candidate }
              }
            }
            target = best.symbolId
            heuristic = true
          }
        }
        if (target) (heuristic ? updateEdgeHeuristic : updateEdge).run(target, target, row.edge_id)
      } else if (key.startsWith("dom:")) {
        const target = byDom.get(key.slice("dom:".length))
        if (target) updateEdge.run(target, target, row.edge_id)
      } else if (key.startsWith("css_var:")) {
        const target = byCssVar.get(key.slice("css_var:".length))
        if (target) updateEdge.run(target, target, row.edge_id)
      } else if (key.startsWith("route:")) {
        const target = byRoute.get(key.slice("route:".length))
        if (target) updateEdge.run(target, target, row.edge_id)
      } else if (key.startsWith("tag:")) {
        const target = byTag.get(key.slice("tag:".length))
        if (target) updateEdge.run(target, target, row.edge_id)
      }
    }
  })
  tx()
}

/* ------------------------------------------------------------------------- *
 * Аудит c22 (P1-9): инкрементальная перепривязка после точечной правки.
 * Область ограничена изменёнными файлами: карты строятся только по их
 * экспортам/импортам/спец-символам, а перепривязываются только рёбра
 * (а) изменённых файлов (from_file_id IN новые id — свежие вставки с NULL),
 * (б) чужие рёбра с target_key изменённых путей (file:...) или их
 * экспортированных имён (global:...) — их цели были обнулены в commit.
 * Эвристические рёбра помечаются confidence='heuristic' (как в полном
 * режиме) — позже полный scan-проход перепривяжет их точно.
 * ------------------------------------------------------------------------- */
function rebindEdgesScoped(db: Database.Database, graphs: ParsedFileGraph[], deletedPaths: string[]): void {
  // Новые file_id только ЖИВЫХ графов (удалённые путей в files больше нет).
  const fileIdByAbs = new Map<string, number>()
  const fileIdStmt = db.prepare("SELECT file_id FROM files WHERE abs_path = ?")
  for (const graph of graphs) {
    const row = fileIdStmt.get(graph.absPath) as { file_id: number } | undefined
    if (row) fileIdByAbs.set(graph.absPath, row.file_id)
  }
  const newFileIds = [...fileIdByAbs.values()]

  // --- Карты (scoped): экспорты изменённых файлов и их импортов ------------
  const EXPORT_KINDS = "('function','class','variable','cjs_export','web_component')"
  const byFileAndName = new Map<number, Map<string, string>>()
  const addExportRow = (row: { symbol_id: string; file_id: number; name: string }) => {
    const perFile = byFileAndName.get(row.file_id) ?? new Map<string, string>()
    if (!perFile.has(row.name)) perFile.set(row.name, row.symbol_id)
    byFileAndName.set(row.file_id, perFile)
  }
  // Экспорты самих изменённых файлов — из свежих графов (без SQL).
  const exportedNames = new Set<string>()
  for (const graph of graphs) {
    const fileId = fileIdByAbs.get(graph.absPath)
    if (!fileId) continue
    for (const symbol of graph.symbols) {
      if (symbol.exported && ["function", "class", "variable", "cjs_export", "web_component"].includes(symbol.kind)) {
        addExportRow({ symbol_id: symbol.symbolId, file_id: fileId, name: symbol.name })
        exportedNames.add(symbol.name)
      }
    }
  }
  // Куда смотрят file:-рёбра изменённых файлов (для import-aware резолва).
  // Аудит тестов ARCH4 (§2): ключ — по правилу регистра ФС (единый
  // fileEdgeKeyBody), а не безусловный lower.
  const importedAbsPaths = new Set<string>()
  for (const graph of graphs) {
    for (const edge of graph.edges) {
      const match = /^file:(.+)$/.exec(edge.targetKey)
      if (match) importedAbsPaths.add(fileEdgeKeyBody(match[1]))
    }
  }
  const byFile = new Map<string, number>()
  const fileRowStmt = db.prepare("SELECT file_id, abs_path FROM files")
  for (const row of fileRowStmt.all() as Array<{ file_id: number; abs_path: string }>) {
    byFile.set(fileEdgeKeyBody(row.abs_path), row.file_id)
    if (importedAbsPaths.has(fileEdgeKeyBody(row.abs_path))) {
      // Экспорты импортируемых файлов — scoped SELECT по file_id.
      for (const exp of db.prepare(`SELECT symbol_id, file_id, name FROM symbols WHERE file_id = ? AND exported = 1 AND kind IN ${EXPORT_KINDS}`).all(row.file_id) as Array<{ symbol_id: string; file_id: number; name: string }>) {
        addExportRow(exp)
      }
    }
  }
  // Глобальные кандидаты — только по именам, экспортируемым изменёнными
  // файлами (остальные global:-цели не менялись и уже привязаны).
  const globalCandidates = new Map<string, Array<{ symbolId: string; fileId: number }>>()
  for (const namesChunk of chunkArray([...exportedNames], REBIND_CHUNK_SIZE)) {
    const placeholders = namesChunk.map(() => "?").join(",")
    for (const row of db.prepare(`SELECT symbol_id, file_id, name FROM symbols WHERE exported = 1 AND kind IN ${EXPORT_KINDS} AND name IN (${placeholders})`).all(...namesChunk) as Array<{ symbol_id: string; file_id: number; name: string }>) {
      const list = globalCandidates.get(row.name) ?? []
      list.push({ symbolId: row.symbol_id, fileId: row.file_id })
      globalCandidates.set(row.name, list)
    }
  }

  // --- Спец-символы (dom/css_var/route/tag) ---------------------------------
  // ТЗ-АРХ-1 (A-10.2d): собираем НЕ только цели рёбер изменённых файлов, но и
  // имена ОПРЕДЕЛЁНЫХ ими спец-символов (html_element/css_var/http_route/
  // web_component) — чужие рёбра с dom:/css_var:/route:/tag:-целями обязаны
  // перепривязываться после правки HTML/CSS/route-файла.
  const specialNames = new Set<string>()
  for (const graph of graphs) {
    for (const edge of graph.edges) {
      const match = /^(?:dom|css_var|route|tag):(.+)$/.exec(edge.targetKey)
      if (match) specialNames.add(match[1])
    }
    for (const symbol of graph.symbols) {
      if (symbol.kind === "html_element" || symbol.kind === "html_form" || symbol.kind === "css_var" || symbol.kind === "http_route" || symbol.kind === "web_component") {
        specialNames.add(symbol.name)
      }
    }
  }
  const byDom = new Map<string, string>()
  const byCssVar = new Map<string, string>()
  const byRoute = new Map<string, string>()
  const byTag = new Map<string, string>()
  for (const namesChunk of chunkArray([...specialNames], REBIND_CHUNK_SIZE)) {
    const placeholders = namesChunk.map(() => "?").join(",")
    for (const row of db.prepare("SELECT symbol_id, kind, name FROM symbols WHERE kind IN ('html_element','html_form','css_var','http_route','web_component') AND name IN (" + placeholders + ")").all(...namesChunk) as Array<{ symbol_id: string; kind: string; name: string }>) {
      if (row.kind === "html_element" || row.kind === "html_form") { if (!byDom.has(row.name)) byDom.set(row.name, row.symbol_id) }
      else if (row.kind === "css_var") { if (!byCssVar.has(row.name)) byCssVar.set(row.name, row.symbol_id) }
      else if (row.kind === "http_route") { if (!byRoute.has(row.name)) byRoute.set(row.name, row.symbol_id) }
      else if (row.kind === "web_component") { if (!byTag.has(row.name)) byTag.set(row.name, row.symbol_id) }
    }
  }

  const fileRelById = new Map<number, string>()
  {
    // rel_path для всех затронутых file_id: новые id + файлы-кандидаты global-резолва.
    const ids = new Set<number>(newFileIds)
    for (const list of globalCandidates.values()) for (const candidate of list) ids.add(candidate.fileId)
    for (const idChunk of chunkArray([...ids], REBIND_CHUNK_SIZE)) {
      const relStmt = db.prepare("SELECT file_id, rel_path FROM files WHERE file_id IN (" + idChunk.map(() => "?").join(",") + ")")
      for (const row of relStmt.all(...idChunk) as Array<{ file_id: number; rel_path: string }>) fileRelById.set(row.file_id, row.rel_path)
    }
  }

  const updateEdge = db.prepare("UPDATE edges SET to_symbol_id = ?, to_file_id = (SELECT file_id FROM symbols WHERE symbol_id = ?) WHERE edge_id = ?")
  const updateEdgeHeuristic = db.prepare("UPDATE edges SET to_symbol_id = ?, to_file_id = (SELECT file_id FROM symbols WHERE symbol_id = ?), confidence = 'heuristic' WHERE edge_id = ?")
  const updateFileEdge = db.prepare("UPDATE edges SET to_file_id = ? WHERE edge_id = ?")

  // Ключи перепривязки для ЧУЖИХ рёбер: file:-цели изменённых путей,
  // global:-цели их экспортов и кросс-языковые dom/css_var/route/tag-цели
  // определённых ими спец-символов (A-10.2d).
  // Аудит тестов ARCH4 (§2): ключи перепривязки — через единый fileEdgeKey
  // (регистр по свойству ФС цели), а не безусловный lower.
  const foreignFileKeys = [...new Set([...graphs.map(g => fileEdgeKey(g.absPath)), ...deletedPaths.map(p => fileEdgeKey(p))])]
  const foreignGlobalKeys = [...exportedNames].map(n => `global:${n}`)
  const foreignDomKeys: string[] = []
  const foreignCssVarKeys: string[] = []
  const foreignRouteKeys: string[] = []
  const foreignTagKeys: string[] = []
  for (const graph of graphs) {
    for (const symbol of graph.symbols) {
      if (symbol.kind === "html_element" || symbol.kind === "html_form") foreignDomKeys.push(`dom:${symbol.name}`)
      else if (symbol.kind === "css_var") foreignCssVarKeys.push(`css_var:${symbol.name}`)
      else if (symbol.kind === "http_route") foreignRouteKeys.push(`route:${symbol.name}`)
      else if (symbol.kind === "web_component") foreignTagKeys.push(`tag:${symbol.name}`)
    }
  }
  const foreignSymbolKeys = [...new Set([...foreignGlobalKeys, ...foreignDomKeys, ...foreignCssVarKeys, ...foreignRouteKeys, ...foreignTagKeys])]
  const tx = db.transaction(() => {
    // --- Проход 1 (file:-рёбра; A-10.2c: ВСЕ IN-списки чанками ≤ REBIND_CHUNK_SIZE) ---
    {
      const rowsById = new Map<number, { edge_id: number; target_key: string }>()
      // (а) свежие рёбра изменённых файлов (from_file_id IN новые id — чанками).
      for (const idChunk of chunkArray(newFileIds, REBIND_CHUNK_SIZE)) {
        const part = db.prepare(
          `SELECT edge_id, target_key FROM edges WHERE to_file_id IS NULL AND target_key LIKE 'file:%' AND from_file_id IN (${idChunk.map(() => "?").join(",")})`,
        ).all(...idChunk) as Array<{ edge_id: number; target_key: string }>
        for (const row of part) rowsById.set(row.edge_id, row)
      }
      // (б) чужие рёбра с file:-целями изменённых путей — точное совпадение
      // канонических ключей (LOWER больше не нужен: с версии 5 все ключи
      // пишет единый fileEdgeKey; на Windows/macOS они уже в нижнем регистре).
      for (const keyChunk of chunkArray(foreignFileKeys, REBIND_CHUNK_SIZE)) {
        const part = db.prepare(
          `SELECT edge_id, target_key FROM edges WHERE to_file_id IS NULL AND target_key LIKE 'file:%' AND target_key IN (${keyChunk.map(() => "?").join(",")})`,
        ).all(...keyChunk) as Array<{ edge_id: number; target_key: string }>
        for (const row of part) rowsById.set(row.edge_id, row)
      }
      for (const row of rowsById.values()) {
        const target = byFile.get(fileEdgeKeyBody(row.target_key.slice("file:".length)))
        if (target) updateFileEdge.run(target, row.edge_id)
      }
    }
    // --- Проход 2 (символьные и кросс-языковые рёбра) ---
    const importsByFile = new Map<number, Set<number>>()
    const reexportsByFile = new Map<number, Set<number>>()
    {
      const rowsById = new Map<number, { edge_id: number; from_file_id: number; target_key: string }>()
      // (а) свежие рёбра изменённых файлов — чанками from_file_id ≤ 500.
      for (const idChunk of chunkArray(newFileIds, REBIND_CHUNK_SIZE)) {
        const part = db.prepare(
          `SELECT edge_id, from_file_id, target_key FROM edges WHERE to_symbol_id IS NULL AND (target_key LIKE 'global:%' OR target_key LIKE 'dom:%' OR target_key LIKE 'css_var:%' OR target_key LIKE 'route:%' OR target_key LIKE 'tag:%') AND from_file_id IN (${idChunk.map(() => "?").join(",")})`,
        ).all(...idChunk) as Array<{ edge_id: number; from_file_id: number; target_key: string }>
        for (const row of part) rowsById.set(row.edge_id, row)
      }
      // (б) чужие рёбра с целями экспортов/спец-символов изменённых файлов.
      for (const keyChunk of chunkArray(foreignSymbolKeys, REBIND_CHUNK_SIZE)) {
        const part = db.prepare(
          `SELECT edge_id, from_file_id, target_key FROM edges WHERE to_symbol_id IS NULL AND (target_key LIKE 'global:%' OR target_key LIKE 'dom:%' OR target_key LIKE 'css_var:%' OR target_key LIKE 'route:%' OR target_key LIKE 'tag:%') AND target_key IN (${keyChunk.map(() => "?").join(",")})`,
        ).all(...keyChunk) as Array<{ edge_id: number; from_file_id: number; target_key: string }>
        for (const row of part) rowsById.set(row.edge_id, row)
      }
      const rows = [...rowsById.values()]
      if (!rows.length) return // работы нет (после Pass 1)
      // ТЗ-АРХ-1 (A-10.2e): карты импортов нужны ВСЕМ затронутым файлам прохода 2
      // (включая чужие from_file_id с foreign-целями), а не только newFileIds —
      // иначе import-aware резолв их global:-рёбер падал в глобальный fallback.
      const fromFileIds = new Set<number>(rows.map(row => row.from_file_id))
      for (const idChunk of chunkArray([...fromFileIds], REBIND_CHUNK_SIZE)) {
        const importRows = db.prepare(`SELECT from_file_id, to_file_id, edge_kind FROM edges WHERE to_file_id IS NOT NULL AND edge_kind IN ('IMPORTS','REEXPORTS','HTML_LINKS_SCRIPT') AND from_file_id IN (${idChunk.map(() => "?").join(",")})`).all(...idChunk) as Array<{ from_file_id: number; to_file_id: number; edge_kind: string }>
        for (const row of importRows) {
          if (row.edge_kind === "REEXPORTS") {
            const reBucket = reexportsByFile.get(row.from_file_id) ?? new Set<number>()
            reBucket.add(row.to_file_id)
            reexportsByFile.set(row.from_file_id, reBucket)
          }
          const bucket = importsByFile.get(row.from_file_id) ?? new Set<number>()
          bucket.add(row.to_file_id)
          importsByFile.set(row.from_file_id, bucket)
        }
      }
      for (const row of rows) {
        const key = row.target_key
        if (key.startsWith("global:")) {
          const name = key.slice("global:".length)
          const baseName = name.split(".")[0]
          let target: string | undefined
          let heuristic = false
          // Приоритет 1: прямые импорты файла-источника.
          for (const impFileId of importsByFile.get(row.from_file_id) ?? []) {
            const perFile = byFileAndName.get(impFileId)
            target = perFile?.get(name) ?? perFile?.get(baseName)
            if (target) break
          }
          // Приоритет 2: 1-hop реэкспорты из импортированных barrel-файлов.
          if (!target) {
            outer: for (const impFileId of importsByFile.get(row.from_file_id) ?? []) {
              for (const reFileId of reexportsByFile.get(impFileId) ?? []) {
                const perFile = byFileAndName.get(reFileId)
                target = perFile?.get(name) ?? perFile?.get(baseName)
                if (target) break outer
              }
            }
          }
          // Приоритет 3: глобальный fallback с маркировкой неоднозначности.
          if (!target) {
            const candidates = globalCandidates.get(name) ?? globalCandidates.get(baseName)
            if (candidates?.length === 1) target = candidates[0].symbolId
            else if (candidates && candidates.length > 1) {
              const fromRel = fileRelById.get(row.from_file_id)
              let best = candidates[0]
              let bestScore = -1
              if (fromRel) {
                for (const candidate of candidates) {
                  const rel = fileRelById.get(candidate.fileId) ?? ""
                  let common = 0
                  const minLen = Math.min(rel.length, fromRel.length)
                  while (common < minLen && rel[common] === fromRel[common]) common++
                  if (common > bestScore) { bestScore = common; best = candidate }
                }
              }
              target = best.symbolId
              heuristic = true
            }
          }
          if (target) (heuristic ? updateEdgeHeuristic : updateEdge).run(target, target, row.edge_id)
        } else if (key.startsWith("dom:")) {
          const target = byDom.get(key.slice("dom:".length))
          if (target) updateEdge.run(target, target, row.edge_id)
        } else if (key.startsWith("css_var:")) {
          const target = byCssVar.get(key.slice("css_var:".length))
          if (target) updateEdge.run(target, target, row.edge_id)
        } else if (key.startsWith("route:")) {
          const target = byRoute.get(key.slice("route:".length))
          if (target) updateEdge.run(target, target, row.edge_id)
        } else if (key.startsWith("tag:")) {
          const target = byTag.get(key.slice("tag:".length))
          if (target) updateEdge.run(target, target, row.edge_id)
        }
      }
    }
  })
  tx()
}
