/**
 * ДЕ25: журнал правок файлов, baseline-снапшоты и ПОСТРОЧНЫЙ дифф для отчёта.
 *
 * Ключевое разделение ответственности (см. план ДЕ25):
 *
 *   ОТКАТ  = полные байты baseline. Снимаются ОДИН раз при первом касании файла
 *            в рамках задачи. Откат = записать эти байты обратно (или удалить
 *            файл, если его не было). Не зависит от числа, порядка и перекрытия
 *            правок.
 *   ДИФФ   = только для показа в отчёте. Считается `baseline ↔ финальное
 *            содержимое`. Ошибка в диффе — косметика: откат берёт baseline-байты
 *            и физически не может пострадать от неверной визуализации.
 *
 * Поэтому весь код ниже — чистый (без ФС) и легко тестируемый. Работа с диском
 * живёт в manager.ts, у которого есть `node:fs`.
 *
 * Модуль намеренно НЕ импортирует `./types`, чтобы types.ts мог импортировать
 * его без циклической зависимости. Единственный импорт — `../tool-safety`:
 * модуль тоже чистый и сам ничего не импортирует, поэтому цикла не создаёт.
 */

import { classifyToolSafety } from "../tool-safety"
import { effectiveCalls } from "../effective-calls"

/** Удалось ли снять baseline перед правкой. */
export type SnapshotState = "captured" | "unavailable"

/**
 * Итог попытки отката одного файла.
 * - `restored` — baseline записан обратно (или файл удалён, если его не было);
 * - `skipped_changed_externally` — после нашей правки файл менялся снаружи,
 *   откат отменён (safety-valve: не стираем чужую работу);
 * - `unavailable` — снапшота нет (удалённый MCP-сервер, нелокальный путь,
 *   вытеснение задачи из пула);
 * - `error` — ошибка ФС.
 */
export type RestoreResult = "restored" | "skipped_changed_externally" | "unavailable" | "error"

/** Слепок файла до первой правки в рамках задачи. */
export interface FileBaseline {
  /** Путь в том виде, в каком его назвал инструмент (для отчёта). */
  path: string
  /** Существовал ли файл до правки. false — откат означает удаление. */
  existedBefore: boolean
  /** Ключ байтов в хранилище снапшотов. null — байты не сохранены. */
  baselineRef: string | null
  /** Резолвится ли путь в локальный файл. false — откат `unavailable`. */
  local: boolean
  capturedAt: number
}

/** Запись журнала: факт одной правки. Едет в JSON пула задач. */
export interface FileEditEntry {
  tool: string
  path: string
  /** Инструмент завершился без ошибки. */
  ok: boolean
  iteration: number
  ts: number
  snapshot: SnapshotState
  /** Правка откачена (авто при `report === null` либо по команде). */
  rolledBack?: boolean
  /** Итог отката, если он был. */
  restore?: RestoreResult
}

/** Cap журнала: правок в задаче может быть много, JSON пула не должен пухнуть. */
const FILE_JOURNAL_CAP = 100

/** Добавление в журнал с соблюдением cap (вытесняются самые старые записи). */
export function pushJournalEntry(journal: FileEditEntry[], entry: FileEditEntry): void {
  journal.push(entry)
  if (journal.length > FILE_JOURNAL_CAP) journal.splice(0, journal.length - FILE_JOURNAL_CAP)
}

/** Уникальные пути журнала в порядке первого касания. */
export function journalPaths(journal: FileEditEntry[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const e of journal) {
    if (seen.has(e.path)) continue
    seen.add(e.path)
    out.push(e.path)
  }
  return out
}

// ---------------------------------------------------------------------------
// Детектор write-вызовов — единый источник истины
// ---------------------------------------------------------------------------

/**
 * Вид записи. Разные виды требуют разной работы перед вызовом, поэтому реестр
 * различает их, а не сводит всё к «это запись».
 */
export type WriteToolKind = "single" | "pair" | "scoped" | "opaque"

/**
 * Что честно можно обещать по откату:
 *   • `snapshot` — путь известен до вызова, baseline снимается точно;
 *   • `scan`     — набор файлов выяснится обходом объявленного скоупа;
 *   • `none`     — набор файлов непредсказуем, откат обещать нельзя.
 */
export type RollbackSupport = "snapshot" | "scan" | "none"

interface WriteToolSpec {
  kind: WriteToolKind
  rollback: RollbackSupport
  /** Ключи путей. Для `pair` первый — основная цель. */
  pathKeys?: readonly string[]
  /** Инструменты с диспетчеризацией по режиму пишут не во всех режимах. */
  modeKey?: string
  writeModes?: readonly string[]
  /** Ключи, объявляющие скоуп (глоб). */
  scopeKeys?: readonly string[]
  /** Почему откат недоступен — уходит в UI как причина. */
  reason?: string
}

/**
 * Реестр write-инструментов — единый источник истины.
 *
 * Раньше запись угадывалась регэкспом по имени. Прогон по реальному каталогу
 * (`.mcp-hub/cache/server-tools.json`) показал цену догадки: 11 пишущих
 * инструментов проходили мимо журнала. Причины оказались разными, поэтому
 * список ниже опирается на фактические схемы, а не на созвучие имён:
 *   • у серены путь лежит в `relative_path` — его отсутствие в PATH_ARG_KEYS
 *     роняло даже `rename_symbol`, который подходит по имени;
 *   • `file_manager` и `refactor_batch` прячут запись за `mode`;
 *   • `move_file` затрагивает два пути, а не один.
 *
 * Ключ — имя без префикса сервера: хаб зовёт инструменты как
 * `serena__rename_symbol`, но одноимённые инструменты разных серверов
 * ведут себя одинаково.
 */
const WRITE_TOOLS: Record<string, WriteToolSpec> = {
  run_command: { kind: "opaque", rollback: "none" },
  rollback_edits: { kind: "opaque", rollback: "none" },
  push_files: { kind: "scoped", rollback: "none" },
  create_or_update_file: { kind: "single", rollback: "snapshot", pathKeys: ["path"] },
  // --- filesystem, zenith-mcp: путь прямо в аргументах ---
  write_file: { kind: "single", rollback: "snapshot", pathKeys: ["path"] },
  edit_file: { kind: "single", rollback: "snapshot", pathKeys: ["path"] },
  create_directory: { kind: "single", rollback: "snapshot", pathKeys: ["path"] },
  // Исчезновение исходника — тоже правка, поэтому пути два.
  move_file: { kind: "pair", rollback: "snapshot", pathKeys: ["destination", "source"] },

  // --- zenith-mcp: запись зависит от режима; `info` только читает ---
  file_manager: {
    kind: "pair",
    rollback: "snapshot",
    pathKeys: ["path", "destination", "source"],
    modeKey: "mode",
    writeModes: ["mkdir", "delete", "move"],
  },
  refactor_batch: {
    kind: "scoped",
    rollback: "scan",
    pathKeys: ["file"],
    scopeKeys: ["fileScope"],
    modeKey: "mode",
    writeModes: ["apply", "reapply", "restore"],
  },
  stashRestore: {
    kind: "opaque",
    rollback: "none",
    modeKey: "mode",
    writeModes: ["apply", "restore"],
    reason: "восстанавливает файлы своим механизмом — набор путей известен только ему",
  },

  // --- serena: путь в relative_path ---
  create_text_file: { kind: "single", rollback: "snapshot", pathKeys: ["relative_path"] },
  replace_content: { kind: "single", rollback: "snapshot", pathKeys: ["relative_path"] },
  replace_symbol_body: { kind: "single", rollback: "snapshot", pathKeys: ["relative_path"] },
  insert_after_symbol: { kind: "single", rollback: "snapshot", pathKeys: ["relative_path"] },
  insert_before_symbol: { kind: "single", rollback: "snapshot", pathKeys: ["relative_path"] },
  replace_in_files: {
    kind: "scoped",
    rollback: "scan",
    pathKeys: ["relative_path"],
    scopeKeys: ["paths_include_glob"],
  },
  // Правки уезжают во все файлы со ссылками на символ; список знает только серена,
  // поэтому одного `relative_path` для отката недостаточно — нужен обход скоупа.
  rename_symbol: { kind: "scoped", rollback: "scan", pathKeys: ["relative_path"] },
  safe_delete_symbol: { kind: "scoped", rollback: "scan", pathKeys: ["relative_path"] },
  execute_shell_command: {
    kind: "opaque",
    rollback: "none",
    reason: "произвольная команда: может писать и вне разрешённых каталогов",
  },

  // --- git: индекс и история не меняют содержимое, поэтому здесь только checkout ---
  git_checkout: {
    kind: "opaque",
    rollback: "none",
    pathKeys: ["repo_path"],
    reason: "переписывает рабочее дерево вместе с HEAD; вернуть файлы, не вернув HEAD, — рассогласование",
  },
}

/**
 * Подстраховка для инструментов, которых нет в реестре.
 *
 * Реестр снят с каталога в конкретный момент, а серверы обновляются. Проверено
 * на себе: `presets.ts` знал 7 инструментов серены из 29. Поэтому незнакомое
 * имя, похожее на запись, всё же снимает baseline — но помечается `known: false`,
 * чтобы пробел был виден, а не молчал.
 */
export const WRITE_TOOL_RE = /(write|edit|create|patch|apply|delete|move|rename|mkdir)/i

/** Ключи аргументов, из которых берётся путь файла. */
export const PATH_ARG_KEYS = [
  "path",
  "file",
  "file_path",
  "filePath",
  "filename",
  // Серена зовёт путь так; без этого ключа терялись все её правки.
  "relative_path",
  "target",
  "dest",
  "destination",
] as const

export interface WriteClassification {
  kind: WriteToolKind
  rollback: RollbackSupport
  /** Пути в том виде, в каком их передал инструмент. */
  paths: string[]
  /** Глобы объявленного скоупа — для обхода до/после. */
  scopeGlobs: string[]
  /** false — инструмента нет в реестре, покрытие под вопросом. */
  known: boolean
  reason?: string
}

/** Имя без префикса сервера: `serena__rename_symbol` → `rename_symbol`. */
function bareToolName(toolName: string): string {
  const i = toolName.lastIndexOf("__")
  return i === -1 ? toolName : toolName.slice(i + 2)
}

/**
 * ТЗ-3 (B11): пути, затрагиваемые патчем apply_patch — разбор заголовков
 * *** Update/Add/Delete File:, *** Move to:, --- a/ и +++ b/. Чистые регэкспы
 * без импорта парсера: classifyWriteCall остаётся свободным от ФС, а битый
 * патч не роняет классификацию (пустой список путей = opaque).
 */
export function patchHeaderPaths(patch: string): string[] {
  const paths: string[] = []
  const push = (value: string) => {
    const clean = value.trim()
    if (clean && clean !== "/dev/null" && !paths.includes(clean)) paths.push(clean)
  }
  for (const line of patch.split(/\r?\n/)) {
    let match = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/.exec(line)
    if (match) { push(match[1]); continue }
    match = /^\*\*\*\s+Move to:\s*(.+?)\s*$/.exec(line)
    if (match) { push(match[1]); continue }
    match = /^---\s+(\S+)(?:\t.*)?$/.exec(line)
    if (match) { push(match[1].replace(/^[ab]\//, "")); continue }
    match = /^\+\+\+\s+(\S+)(?:\t.*)?$/.exec(line)
    if (match) push(match[1].replace(/^[ab]\//, ""))
  }
  return paths
}

/**
 * Инструменты записи, разрешённые воркерам (ДЕ26).
 *
 * Правило: воркер пишет только через операции с ИЗВЕСТНЫМ НАБОРОМ путей,
 * чтобы baseline снимался точно, и откат был возвратом байтов, а не догадкой.
 * Всё остальное (`rename_symbol`, `refactor_batch`, `replace_in_files`,
 * `stashRestore`, `git_checkout`) правит наборы файлов, которые сервер
 * вычисляет сам: заранее их не узнать, а значит и не откатить.
 *
 * c17 (аудит c16, §3.2): добавлен нативный apply_patch. Он многофайловый, но
 * пути перечислены в заголовках патча (*** Update/Add/Delete File:, --- a/,
 * +++ b/) — classifyWriteCall их извлекает (patchHeaderPaths) и помечает
 * rollback: "snapshot" на КАЖДЫЙ файл, поэтому гарантия отката сохраняется;
 * воркер получает самый токен-эффективный инструмент правок.
 *
 * Сверка идёт по имени БЕЗ префикса, а не по имени сервера. Причина
 * практическая: префиксы алиасятся (zenith-mcp выдаётся как `zen__`), и
 * правило «разрешён только filesystem» ломалось бы при смене алиаса. Как
 * следствие, одноимённые write_file/edit_file у zenith тоже проходят — это
 * осознанно: по схеме они такие же однофайловые с ключом `path`, поэтому
 * гарантия отката для них выполняется.
 */
export const WORKER_WRITE_ALLOWLIST: readonly string[] = [
  "write_file",
  "edit_file",
  "create_directory",
  "move_file",
  "apply_patch",
]

export interface WriteGateResult<T> {
  /** Инструменты, которые воркер получит. */
  defs: T[]
  /** Отсеянные имена — уходят в лог задачи, чтобы отказ не был молчаливым. */
  dropped: string[]
  /** Отсеянные как исполняющие произвольный код — отдельно, причина иная. */
  droppedUnsafe: string[]
}

/**
 * Убирает из набора инструменты записи вне allowlist.
 *
 * Заглушка не подставляется: если инструмента нет в наборе, воркер его не
 * вызовет — проверка состава при вызове уже принудительная (worker.ts §1032).
 */
export function filterWriteToolsForWorker<T extends { name: string; description?: string }>(
  defs: readonly T[],
): WriteGateResult<T> {
  const kept: T[] = []
  const dropped: string[] = []
  const droppedUnsafe: string[] = []
  for (const def of defs) {
    const bare = bareToolName(def.name)
    // Исполнение произвольного кода воркеру недоступно: shell обходит и реестр
    // правок, и проверку путей, поэтому журнал задачи перестаёт быть полным, а
    // откат — достоверным. Ограничение адресовано ИМЕННО воркерам: внешние
    // клиенты хаба ходят через callTool и управляются галочками в дашборде.
    const i = def.name.lastIndexOf("__")
    const srv = i === -1 ? "" : def.name.slice(0, i)
    if (classifyToolSafety(srv, bare, def.description).blocked) {
      droppedUnsafe.push(def.name)
      continue
    }
    const writes = bare in WRITE_TOOLS || WRITE_TOOL_RE.test(bare)
    if (writes && !WORKER_WRITE_ALLOWLIST.includes(bare)) {
      dropped.push(def.name)
      continue
    }
    kept.push(def)
  }
  return { defs: kept, dropped, droppedUnsafe }
}

/** Непустые строковые значения по списку ключей, в порядке ключей. */
function pickStrings(args: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = []
  for (const key of keys) {
    const raw = args[key]
    if (typeof raw === "string" && raw.trim()) out.push(raw.trim())
  }
  return out
}

/**
 * «Пишет ли этот вызов, куда именно и можно ли обещать откат» — или null,
 * если вызов только читает.
 *
 * Чистая функция: никакой ФС, никакого состояния. Резолв путей в абсолютные —
 * забота manager.ts, который единственный знает разрешённые каталоги.
 */
export function classifyWriteCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
): WriteClassification | null {
  if (!toolName) return null
  const bag = args ?? {}
  const calls = effectiveCalls({ name: toolName, arguments: bag })
  if (calls.length !== 1 || calls[0].name !== toolName) {
    const writes = calls.map(call => classifyWriteCall(call.name, call.arguments)).filter((value): value is WriteClassification => value !== null)
    if (!writes.length) return null
    return {
      kind: writes.length === 1 ? writes[0].kind : "scoped",
      rollback: writes.every(write => write.rollback === "snapshot") ? "snapshot" : "none",
      paths: [...new Set(writes.flatMap(write => write.paths))],
      scopeGlobs: [...new Set(writes.flatMap(write => write.scopeGlobs))],
      known: writes.every(write => write.known),
    }
  }
  if (["call_tool", "batch_call"].includes(bareToolName(toolName))) return { kind: "opaque", rollback: "none", paths: [], scopeGlobs: [], known: false }
  // ТЗ-3 (B11): apply_patch — пути в заголовках патча (а также path-ключи
  // аргументов для совместимости с именной классификацией); по ним снимаются
  // baseline-снапшоты, считается fileDiff, staleFileReads и isWebWrite
  // (в том числе при вызове через call_tool — развёртка выше).
  if (bareToolName(toolName) === "apply_patch") {
    const paths = [
      ...(typeof bag.patch === "string" ? patchHeaderPaths(bag.patch) : []),
      ...pickStrings(bag, PATH_ARG_KEYS),
    ]
    const unique = [...new Set(paths)]
    return unique.length
      ? { kind: unique.length > 1 ? "scoped" : "single", rollback: "snapshot", paths: unique, scopeGlobs: [], known: true }
      : { kind: "opaque", rollback: "none", paths: [], scopeGlobs: [], known: true, reason: "пути в патче не распознаны" }
  }
  const spec = WRITE_TOOLS[bareToolName(toolName)]

  if (!spec) {
    // S13 (ARCH7 7.2, P0-03): edit_symbol удалён из native-tools, но его голое имя
    // всё равно содержит "edit" и ловится общей WRITE_TOOL_RE — без этого исключения
    // classifyWriteCall ошибочно считал его записью (kind: "single") вместо null.
    if (bareToolName(toolName) === "edit_symbol") return null
    if (!WRITE_TOOL_RE.test(bareToolName(toolName))) return null
    const paths = pickStrings(bag, PATH_ARG_KEYS)
    return {
      kind: paths.length ? "single" : "opaque",
      rollback: paths.length ? "snapshot" : "none",
      paths,
      scopeGlobs: [],
      known: false,
    }
  }

  // Режимные инструменты: в прочих режимах вызов только читает.
  if (spec.modeKey && spec.writeModes) {
    const mode = bag[spec.modeKey]
    if (typeof mode !== "string" || !spec.writeModes.includes(mode)) return null
  }

  // Ключи из реестра — приоритет. Но один и тот же по смыслу инструмент у
  // разных серверов зовёт аргумент по-разному (`path` против `file_path`),
  // поэтому при промахе добираем общим списком: реестр уточняет поведение,
  // а не сужает его.
  let paths = pickStrings(bag, spec.pathKeys ?? PATH_ARG_KEYS)
  if (!paths.length) paths = pickStrings(bag, PATH_ARG_KEYS)
  const scopeGlobs = pickStrings(bag, spec.scopeKeys ?? [])

  // Вызов пишущий, но путей не сообщил. Честнее отдать «откат недоступен»,
  // чем промолчать и потерять правку.
  if (spec.rollback !== "none" && !paths.length && !scopeGlobs.length) {
    return {
      kind: spec.kind,
      rollback: "none",
      paths: [],
      scopeGlobs: [],
      known: true,
      reason: "инструмент не сообщил путь",
    }
  }

  return {
    kind: spec.kind,
    rollback: spec.rollback,
    paths,
    scopeGlobs,
    known: true,
    reason: spec.reason,
  }
}

/**
 * «Это write-вызов, и вот путь» — или null.
 *
 * Обёртка над `classifyWriteCall` для потребителей, которым нужен ровно один
 * путь (заметка `filesChanged`, однофайловый снапшот). Для `rollback: "none"`
 * возвращает null: у таких вызовов путь либо не про содержимое файла
 * (`repo_path` у checkout), либо неизвестен.
 */
export function detectWriteTarget(
  toolName: string,
  args: Record<string, unknown> | undefined,
): { path: string } | null {
  const found = classifyWriteCall(toolName, args)
  if (!found || found.rollback === "none" || !found.paths.length) return null
  return { path: found.paths[0] }
}

// ---------------------------------------------------------------------------
// Построчный дифф (LCS) — ТОЛЬКО для отчёта
// ---------------------------------------------------------------------------

export type HunkKind = "replace" | "delete" | "insert"

/**
 * Один построчный ханк отчёта.
 * `line` — номер строки (1-based): для replace/delete в baseline, для insert —
 * в финальном содержимом.
 */
export interface DiffHunk {
  kind: HunkKind
  line: number
  before?: string
  after?: string
}

export interface LineDiff {
  hunks: DiffHunk[]
  bytesBaseline: number
  bytesFinal: number
  /** Ханков было больше cap — список подрезан. */
  truncated?: boolean
}

/** Максимум ханков в отчёте: дифф — для чтения человеком, не дамп файла. */
const DIFF_HUNK_CAP = 200
/** Потолок клеток DP: выше него точный LCS не считаем (защита от O(n*m) на больших файлах). */
const LCS_CELL_BUDGET = 4_000_000
/** Строки длиннее — обрезаем в отчёте (в diff-показе, не в baseline-байтах). */
const DIFF_LINE_MAX = 500

function clipLine(s: string): string {
  return s.length <= DIFF_LINE_MAX ? s : `${s.slice(0, DIFF_LINE_MAX)}… [+${s.length - DIFF_LINE_MAX} симв.]`
}

/**
 * Разбивка на строки. Единственный завершающий перевод строки не превращается в
 * фантомную пустую строку, иначе каждый нормальный файл давал бы лишний ханк.
 */
export function splitLines(text: string): string[] {
  if (text === "") return []
  const lines = text.split("\n")
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  return lines
}

type Op = { t: "eq" } | { t: "del"; text: string } | { t: "ins"; text: string }

/** Точный LCS-бэктрекинг. Вызывается только когда n*m в пределах бюджета. */
function lcsOps(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  const width = m + 1
  // dp[i][j] — длина LCS суффиксов a[i..], b[j..]. Uint32Array: плотно и без GC-давления.
  const dp = new Uint32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j]
          ? dp[(i + 1) * width + (j + 1)] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)])
    }
  }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: "eq" })
      i++
      j++
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      ops.push({ t: "del", text: a[i] })
      i++
    } else {
      ops.push({ t: "ins", text: b[j] })
      j++
    }
  }
  while (i < n) {
    ops.push({ t: "del", text: a[i] })
    i++
  }
  while (j < m) {
    ops.push({ t: "ins", text: b[j] })
    j++
  }
  return ops
}

/**
 * Грубый дифф для случаев, когда точный LCS не по бюджету: весь изменившийся
 * блок как последовательность replace/delete/insert без выравнивания.
 */
function coarseOps(a: string[], b: string[]): Op[] {
  const ops: Op[] = []
  const common = Math.min(a.length, b.length)
  for (let k = 0; k < common; k++) {
    if (a[k] === b[k]) ops.push({ t: "eq" })
    else {
      ops.push({ t: "del", text: a[k] })
      ops.push({ t: "ins", text: b[k] })
    }
  }
  for (let k = common; k < a.length; k++) ops.push({ t: "del", text: a[k] })
  for (let k = common; k < b.length; k++) ops.push({ t: "ins", text: b[k] })
  return ops
}

/**
 * Построчный дифф `baseline → final`.
 *
 * Только для показа. Сначала срезаются общий префикс и суффикс (типичная правка
 * меняет несколько строк большого файла — без этого DP считался бы по всему
 * файлу), затем на остатке точный LCS либо, если он не по бюджету, грубое
 * построчное сравнение.
 */
export function diffLines(baseline: string, final: string, hunkCap = DIFF_HUNK_CAP): LineDiff {
  const bytesBaseline = Buffer.byteLength(baseline, "utf8")
  const bytesFinal = Buffer.byteLength(final, "utf8")
  if (baseline === final) return { hunks: [], bytesBaseline, bytesFinal }

  const a = splitLines(baseline)
  const b = splitLines(final)

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)

  const ops =
    (midA.length + 1) * (midB.length + 1) <= LCS_CELL_BUDGET ? lcsOps(midA, midB) : coarseOps(midA, midB)

  // Сборка ханков: подряд идущие del+ins склеиваются в replace — иначе замена
  // одной строки читалась бы как «удалили» + «вставили» двумя записями.
  const hunks: DiffHunk[] = []
  let lineA = start + 1
  let lineB = start + 1
  let k = 0
  let truncated = false
  while (k < ops.length) {
    const op = ops[k]
    if (op.t === "eq") {
      lineA++
      lineB++
      k++
      continue
    }
    const dels: string[] = []
    const inss: string[] = []
    while (k < ops.length && ops[k].t !== "eq") {
      const cur = ops[k]
      if (cur.t === "del") dels.push(cur.text)
      else if (cur.t === "ins") inss.push(cur.text)
      k++
    }
    const paired = Math.min(dels.length, inss.length)
    for (let p = 0; p < paired; p++) {
      if (hunks.length >= hunkCap) {
        truncated = true
        break
      }
      hunks.push({ kind: "replace", line: lineA, before: clipLine(dels[p]), after: clipLine(inss[p]) })
      lineA++
      lineB++
    }
    if (!truncated) {
      for (let p = paired; p < dels.length; p++) {
        if (hunks.length >= hunkCap) {
          truncated = true
          break
        }
        hunks.push({ kind: "delete", line: lineA, before: clipLine(dels[p]) })
        lineA++
      }
    }
    if (!truncated) {
      for (let p = paired; p < inss.length; p++) {
        if (hunks.length >= hunkCap) {
          truncated = true
          break
        }
        hunks.push({ kind: "insert", line: lineB, after: clipLine(inss[p]) })
        lineB++
      }
    }
    if (truncated) break
  }

  return truncated ? { hunks, bytesBaseline, bytesFinal, truncated } : { hunks, bytesBaseline, bytesFinal }
}

// ---------------------------------------------------------------------------
// Отчёт, уезжающий заказчику
// ---------------------------------------------------------------------------

export type FileEditStatus = "applied" | "rolled_back" | "rollback_unavailable"

export interface FileEditReport {
  path: string
  status: FileEditStatus
  hunks: DiffHunk[]
  bytesBaseline: number
  bytesFinal: number
  truncated?: boolean
}

/** Инструкция «как откатить» — прикладывается к ответу вместе с отчётом. */
export interface RollbackHint {
  tool: "rollback_edits"
  args: { taskId: string }
  rest: string
}

export function rollbackHint(taskId: string): RollbackHint {
  return {
    tool: "rollback_edits",
    args: { taskId },
    rest: `POST /api/delegate/tasks/${taskId}/rollback`,
  }
}

/** Итог отката задачи — возвращается инструментом `rollback_edits` и REST-роутом. */
export interface RollbackOutcome {
  taskId: string
  files: { path: string; result: RestoreResult }[]
  restored: number
  /** Откат уже выполнялся ранее — повторный вызов идемпотентен. */
  alreadyRolledBack: boolean
  /** Пояснение, когда откатывать нечего или снапшоты недоступны. */
  note?: string
}
