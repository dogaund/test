/**
 * Схема БД code-graph.sqlite: WAL + FTS5 + миграции.
 *
 * Инварианты:
 *  - главный поток открывает БД строго { readonly: true } (WAL-чтение не ждёт
 *    пишущую транзакцию воркера);
 *  - при несовпадении CODE_GRAPH_SCHEMA_VERSION или повреждении файла БД
 *    переименовывается/пересоздаётся без падения хаба;
 *  - благодаря колонке edges.target_key перепривязка to_symbol_id после правки
 *    ОДНОГО файла выполняется одним проходом SQL+JS без перепарсинга соседей.
 */
import fs from "node:fs"
import path from "node:path"
import Database from "better-sqlite3"
import { stripDataUris, type ParsedFileGraph } from "./types"

/**
 * ТЗ-c18 v2 (этап E): версия 2 — новые языки (.vue/.svelte/.scss/.less/.md/.py),
 * kinds (md_section, python class/function/method), медианный детектор
 * минификации и FTS-чистка data:base64. Хранилище прежнее: code-graphs/<sha1>.sqlite
 * (каталог и именование НЕ меняются); при несовпадении версии таблицы
 * пересоздаются, старые БД тихо переиндексируются.
 *
 * ТЗ-АРХ-1 (§3.15, A-10.2): версия 4 — expression index LOWER(target_key) для
 * case-insensitive перепривязки file:-рёбер чанками ≤ REBIND_CHUNK_SIZE.
 * Миграция 3→4 деструктивная по образцу 2→3 (см. openCodeGraphDbWrite):
 * старые таблицы удаляются, индекс строится заново, данные переиндексируются.
 *
 * Аудит тестов ARCH4 (§2): версия 5 — регистрозависимые file:-ключи.
 * Рёбра пишутся через единый fileEdgeKey: на Linux MyService.ts и
 * myservice.ts — РАЗНЫЕ цели (раньше lower-ключ ошибочно склеивал их);
 * на Windows/macOS ключ остаётся в нижнем регистре. Миграция 4→5
 * деструктивная: старые таблицы удаляются, всё переиндексируется.
 */
const CODE_GRAPH_SCHEMA_VERSION = 5

const DDL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 3000;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  file_id       INTEGER PRIMARY KEY,
  rel_path      TEXT NOT NULL UNIQUE,
  abs_path      TEXT NOT NULL UNIQUE,
  ext           TEXT NOT NULL,
  primary_lang  TEXT NOT NULL,
  mtime_ms      REAL NOT NULL,
  size_bytes    INTEGER NOT NULL,
  file_sha256   TEXT NOT NULL,
  line_count    INTEGER NOT NULL,
  is_minified   INTEGER NOT NULL DEFAULT 0,
  syntax_ok     INTEGER NOT NULL DEFAULT 1,
  indexed_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subdocuments (
  subdoc_id     INTEGER PRIMARY KEY,
  file_id       INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  lang          TEXT NOT NULL,
  start_line    INTEGER NOT NULL,
  end_line      INTEGER NOT NULL,
  start_col     INTEGER NOT NULL,
  end_col       INTEGER NOT NULL,
  attrs_json    TEXT
);
CREATE INDEX IF NOT EXISTS idx_subdocs_file ON subdocuments(file_id, start_line);

CREATE TABLE IF NOT EXISTS symbols (
  symbol_id       TEXT PRIMARY KEY,
  file_id         INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  subdoc_id       INTEGER,
  lang            TEXT NOT NULL,
  kind            TEXT NOT NULL,
  name            TEXT NOT NULL,
  qualified_name  TEXT NOT NULL,
  parent_symbol_id TEXT,
  exported        INTEGER NOT NULL DEFAULT 0,
  start_line      INTEGER NOT NULL,
  end_line        INTEGER NOT NULL,
  start_col       INTEGER NOT NULL DEFAULT 1,
  end_col         INTEGER NOT NULL DEFAULT 1,
  signature       TEXT NOT NULL,
  body_sha256     TEXT NOT NULL,
  meta_json       TEXT
);
CREATE INDEX IF NOT EXISTS idx_symbols_file_lines ON symbols(file_id, start_line, end_line);
CREATE INDEX IF NOT EXISTS idx_symbols_name       ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_kind       ON symbols(kind, lang);

CREATE TABLE IF NOT EXISTS edges (
  edge_id          INTEGER PRIMARY KEY,
  from_file_id     INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  from_symbol_id   TEXT,
  to_file_id       INTEGER,
  to_symbol_id     TEXT,
  target_key       TEXT NOT NULL,
  edge_kind        TEXT NOT NULL,
  confidence       TEXT NOT NULL DEFAULT 'exact',
  call_line        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_from   ON edges(from_symbol_id, edge_kind);
CREATE INDEX IF NOT EXISTS idx_edges_to     ON edges(to_symbol_id, edge_kind);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_key, edge_kind);
CREATE INDEX IF NOT EXISTS idx_edges_tofile ON edges(to_file_id);
CREATE INDEX IF NOT EXISTS idx_edges_target_lower ON edges(LOWER(target_key));
`

const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
  symbol_id UNINDEXED,
  name_tokens,
  qualified_name,
  signature,
  rel_path,
  tokenize = 'unicode61 remove_diacritics 0'
);
`

/**
 * Существующая схема БД ДО миграции (аудит c19, P0): версию обязаны читать ДО
 * записи новой, иначе INSERT OR REPLACE затирает старое значение и условие
 * несовпадения не срабатывает никогда — v1-база тихо оставалась со старыми
 * данными под ярлыком schema_version = 2.
 *
 * Порядок источников: meta.schema_version → PRAGMA user_version → наличие
 * старых таблиц без версии (v0/чужой файл). null — свежая пустая БД.
 */
function readExistingSchemaVersion(db: Database.Database): number | null {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined
    const n = row ? Number(row.value) : NaN
    if (Number.isFinite(n) && n > 0) return n
  } catch { /* таблицы meta ещё нет — не наша схема или свежий файл */ }
  try {
    const uv = Number(db.pragma("user_version", { simple: true }))
    if (Number.isFinite(uv) && uv > 0) return uv
  } catch { /* ignore */ }
  try {
    const tables = db.prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name IN ('files','symbols','edges')",
    ).get() as { c: number }
    if (tables && tables.c > 0) return 0
  } catch { /* ignore */ }
  return null
}

/** Пишущее соединение (воркер / краткий одиночный коммит). Создаёт схему. */
export function openCodeGraphDbWrite(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  let db: Database.Database
  try {
    db = new Database(dbPath)
  } catch (error) {
    // Повреждённый файл — пересоздаём, хаб не падает.
    const broken = `${dbPath}.corrupted-${Date.now()}`
    try { fs.renameSync(dbPath, broken) } catch { try { fs.rmSync(dbPath, { force: true }) } catch { /* ignore */ } }
    db = new Database(dbPath)
    void error
  }
  try {
    // c19 (P0): СНАЧАЛА читаем старую версию (meta + PRAGMA user_version) —
    // до DDL и до записи новой. Иначе миграция мертва: INSERT OR REPLACE
    // перезаписывал 'schema_version' до сравнения, и v1-базы никогда не
    // пересоздавались (старые данные тихо жили под ярлыком v2).
    const oldVersion = readExistingSchemaVersion(db)
    // c20: при несовпадении старые таблицы удаляются ДО DDL — DDL содержит
    // REFERENCES files(file_id), и на v1-таблице с другим набором колонок
    // CREATE TABLE IF NOT EXISTS падал «no such column: file_id», ломая
    // открытие базы целиком.
    if (oldVersion !== null && oldVersion !== CODE_GRAPH_SCHEMA_VERSION) {
      db.exec("DROP TABLE IF EXISTS edges; DROP TABLE IF EXISTS symbols_fts; DROP TABLE IF EXISTS symbols; DROP TABLE IF EXISTS subdocuments; DROP TABLE IF EXISTS files;")
    }
    db.exec(DDL)
    try {
      db.exec(FTS_DDL)
    } catch {
      // FTS5 недоступен в сборке — деградируем до LIKE-поиска.
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('fts5', 'off')").run()
    }
    // Страховка от конфигураций, где версии совпали, а таблицы созданы DDL
    // выше только что (fresh) либо уже были совместимы — данные сохраняются.
    // Новая версия пишется ПОСЛЕДНЕЙ — только когда данные ей соответствуют.
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(CODE_GRAPH_SCHEMA_VERSION))
    // ТЗ-c18 v2 (этап E): дублируем версию в PRAGMA user_version (машиночитаемо).
    db.pragma(`user_version = ${CODE_GRAPH_SCHEMA_VERSION}`)
  } catch (error) {
    try { db.close() } catch { /* ignore */ }
    throw error
  }
  return db
}

/** Читающее соединение главного потока: строго readonly. null — БД нет. */
export function openCodeGraphDbRead(dbPath: string): Database.Database | null {
  if (!fs.existsSync(dbPath)) return null
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true })
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined
    if (version && Number(version.value) !== CODE_GRAPH_SCHEMA_VERSION) {
      db.close()
      return null // старая схема — читаем мимо, воркер пересоздаст
    }
    return db
  } catch {
    return null
  }
}

const insertFile = (db: Database.Database) => db.prepare(
  "INSERT INTO files(rel_path, abs_path, ext, primary_lang, mtime_ms, size_bytes, file_sha256, line_count, is_minified, syntax_ok, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
)
const insertSubdoc = (db: Database.Database) => db.prepare(
  "INSERT INTO subdocuments(file_id, kind, lang, start_line, end_line, start_col, end_col, attrs_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
)
const insertSymbol = (db: Database.Database) => db.prepare(
  "INSERT OR REPLACE INTO symbols(symbol_id, file_id, subdoc_id, lang, kind, name, qualified_name, parent_symbol_id, exported, start_line, end_line, start_col, end_col, signature, body_sha256, meta_json) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
)
const insertEdge = (db: Database.Database) => db.prepare(
  "INSERT INTO edges(from_file_id, from_symbol_id, to_file_id, to_symbol_id, target_key, edge_kind, confidence, call_line) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)",
)
const insertFts = (db: Database.Database) => db.prepare(
  "INSERT INTO symbols_fts(symbol_id, name_tokens, qualified_name, signature, rel_path) VALUES (?, ?, ?, ?, ?)",
)

/** camelCase / PascalCase / ACRONYMWord / kebab-case / snake_case → пробельное разбиение для FTS5.
 * ТЗ-c22 (B-02, P0): старая версия добавляла к имени 2 символа стыка
 * ("submitOrder t O") вместо разбиения — поиск "Order"/"submit order"/
 * "Server" полностью промахивался мимо FTS5. Новая версия сохраняет
 * исходный склеенный идентификатор + разбитые токены: и точный запрос
 * "submitOrder", и частичный "order" дают FTS5-матч с BM25-ранжированием. */
export function tokenizeSymbolName(name: string): string {
  const raw = name.trim()
  if (!raw) return ""
  const split = raw
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([a-zA-Z])(\d)/g, "$1 $2")
    .replace(/(\d)([a-zA-Z])/g, "$1 $2")
    .replace(/[_\-./:\\#@$]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  const rawClean = raw.replace(/\s+/g, " ")
  const combined = split && split.toLowerCase() !== rawClean.toLowerCase() ? `${rawClean} ${split}` : (split || rawClean)
  return combined.replace(/\s+/g, " ").trim()
}

/** Безопасное построение FTS5 MATCH-выражения из произвольного запроса.
 * ТЗ-c22 (B-02, P0): спецсимволы FTS5 (/, :, -, +, ., кавычки) и операторы
 * (AND/OR/NOT/NEAR) не экранировались — запросы "POST /api/pay",
 * "--brand-primary", "btn:hover" бросали fts5: syntax error и тихо
 * деградировали в медленный LIKE без ранжирования. Каждый токен
 * оборачивается в двойные кавычки с префиксным "*" — это экранирует
 * всё; null = запрос без единого валидного токена (например "---"),
 * вызывающий обязан уйти в LIKE-фоллбэк. */
export function buildFtsMatchExpr(query: string): string | null {
  const split = query
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^\p{L}\p{N}_$]+/gu, " ")
    .trim()
  const unique: string[] = []
  const seen = new Set<string>()
  for (const tok of split.split(/\s+/)) {
    const clean = tok.replace(/"/g, "").trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(`"${clean}"*`)
    if (unique.length >= 12) break
  }
  return unique.length ? unique.join(" ") : null
}

/** Атомарный коммит одного файла: delete + insert в одной транзакции. */
export function commitFileGraph(db: Database.Database, graph: ParsedFileGraph): void {
  const tx = db.transaction(() => {
    const fileIdRow = db.prepare("SELECT file_id FROM files WHERE abs_path = ?").get(graph.absPath) as { file_id: number } | undefined
    if (fileIdRow) {
      // Аудит c22 (P1-9): входящие рёбра освобождаются ДО удаления записи
      // files — по индексам idx_edges_to/idx_edges_tofile, без полного скана.
      // После коммита перепривязка ищет только NULL-цели: три громоздких
      // UPDATE ... NOT IN по всей БД на каждую правку больше не нужны.
      db.prepare("UPDATE edges SET to_symbol_id = NULL WHERE to_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id = ?)").run(fileIdRow.file_id)
      db.prepare("UPDATE edges SET to_file_id = NULL WHERE to_file_id = ?").run(fileIdRow.file_id)
      // c21 (аудит, B6/P1): symbols_fts — FTS5-таблица БЕЗ внешнего ключа:
      // cascade на неё не действует, и повторный коммит файла копил дубли
      // строк поиска. Чистим FTS-строки старых символов файла ДО удаления
      // записи files (заодно убирает хвосты предыдущих ревизий).
      db.prepare("DELETE FROM symbols_fts WHERE symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id = ?)").run(fileIdRow.file_id)
      db.prepare("DELETE FROM files WHERE file_id = ?").run(fileIdRow.file_id)
    }
    const info = insertFile(db).run(
      graph.relPath, graph.absPath, graph.ext, graph.primaryLang, graph.mtimeMs, graph.sizeBytes,
      graph.sha256, graph.lineCount, graph.isMinified ? 1 : 0, graph.syntaxOk ? 1 : 0, Date.now(),
    )
    const fileId = Number(info.lastInsertRowid)
    for (const subdoc of graph.subdocuments) {
      insertSubdoc(db).run(fileId, subdoc.kind, subdoc.lang, subdoc.startLine, subdoc.endLine, subdoc.startCol, subdoc.endCol, subdoc.attrs ? JSON.stringify(subdoc.attrs) : null)
    }
    const symbolToFile = new Map<string, number>()
    for (const symbol of graph.symbols) {
      insertSymbol(db).run(
        symbol.symbolId, fileId, symbol.lang, symbol.kind, symbol.name, symbol.qualifiedName,
        symbol.parentSymbolId ?? null, symbol.exported ? 1 : 0, symbol.startLine, symbol.endLine,
        symbol.startCol, symbol.endCol, symbol.signature, symbol.bodySha256,
        symbol.meta ? JSON.stringify(symbol.meta) : null,
      )
      symbolToFile.set(symbol.symbolId, fileId)
      const isUtilityNoise = symbol.kind === "css_rule" && symbol.name.startsWith(".") && symbol.meta?.["utility"] === true
      if (!isUtilityNoise) {
        try {
          // Комментарии (в т.ч. русские описания) входят в FTS-текст сигнатуры:
          // поиск «кнопка оплаты» находит правило .btn-primary по комментарию.
          const comments = Array.isArray(symbol.meta?.comments) ? (symbol.meta!.comments as string[]).join(" ") : ""
          // ТЗ-c18 v2 (этап A): data:...;base64 исключается из FTS5-текста.
          insertFts(db).run(symbol.symbolId, tokenizeSymbolName(symbol.name), tokenizeSymbolName(symbol.qualifiedName), stripDataUris(`${symbol.signature} ${comments}`.trim()), graph.relPath)
        } catch { /* FTS5 недоступен — LIKE-фоллбэк */ }
      }
    }
    for (const edge of graph.edges) {
      const fromFile = edge.fromSymbolId ? symbolToFile.get(edge.fromSymbolId) : undefined
      insertEdge(db).run(fromFile ?? fileId, edge.fromSymbolId ?? null, edge.toSymbolId ?? null, edge.targetKey, edge.edgeKind, edge.confidence, edge.callLine)
    }
  })
  tx()
}

/** Закрытие с подавлением ошибок (Windows EBUSY-совместимость). */
export function closeQuietly(db: Database.Database | null | undefined): void {
  if (!db) return
  try { db.close() } catch { /* уже закрыт */ }
}

// ARCH5 §3.5: перепривязка рёбер — code-index/edge-rebind.ts (реэкспорт для прежних импортов).
export { rebindEdges, chunkArray, REBIND_CHUNK_SIZE } from "./edge-rebind"
