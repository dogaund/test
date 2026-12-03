/**
 * ТЗ-3 (B11, соответствие Codex CLI / Cursor): встроенный инструмент пакетных
 * правок apply_patch.
 *
 * Модели не нужно дублировать большие куски кода в JSON-строках oldText/newText
 * с двойным экранированием \n, \", \\ — патч это обычный текст. Это экономит
 * 20–35 % выходных токенов на правках и устраняет главный класс синтаксических
 * ошибок аргументов у открытых моделей.
 *
 * Поддерживаются два диалекта (автоопределение одним парсером):
 *   A. Codex V4A: *** Begin Patch ... *** End Patch с операциями
 *      *** Update File: (+ *** Move to:), *** Add File:, *** Delete File:
 *      и секциями @@ (контекст ' ', удаление '-', вставка '+').
 *   B. Стандартный unified diff: --- a/path / +++ b/path и ханки @@ -l,s +l,s @@.
 *
 * Безопасность и атомарность (критично):
 *   • синтаксическая ошибка, пустой патч, выход любого пути за allowedDirectories,
 *     симлинк вне разрешённых корней или несовпадение любого ханка в любом файле
 *     пакета бросают PreExecutionError ДО первой записи на диск;
 *   • все ханки сначала рассчитываются в памяти для всех файлов пакета
 *     (транзакционный planPatch → проверка → запись);
 *   • поиск позиции ханка двухступенчатый: точное построчное совпадение (с
 *     нормализацией CRLF/LF и сохранением исходного разделителя строк файла),
 *     затем единственное совпадение через нормализацию пробельных серий
 *     (построчно, как edit-tolerance.ts); при ≥ 2 кандидатах — отказ с номерами
 *     конфликтующих строк.
 */

import fsSync from "node:fs"
import path from "node:path"
import { PreExecutionError } from "./pre-execution-error"
import { isPathAllowed } from "./path-guard"
import { resolveGuardedCreatePath } from "./fs/atomic-writer"
import type { ExposedTool } from "./meta-tools"

export const APPLY_PATCH_TOOL_NAME = "apply_patch"

/** Потолок размера патча и файлов — защита от патологических входов. */
const MAX_PATCH_CHARS = 2 * 1024 * 1024
const MAX_FILE_CHARS = 16 * 1024 * 1024

/* ------------------------------------------------------------------------- *
 * Чистый парсер (оба диалекта) — без ФС, тестируется напрямую.              *
 * ------------------------------------------------------------------------- */

export interface PatchHunk {
  /** Старый текст ханка: строки контекста + удаления (без префиксов). */
  oldLines: string[]
  /** Новый текст ханка: строки контекста + вставки (без префиксов). */
  newLines: string[]
  /** Вид каждой строки oldLines (ТЗ-4 N-03): 'ctx' | 'del'. */
  oldKinds?: Array<"ctx" | "del">
  /** Вид каждой строки newLines (ТЗ-4 N-03): 'ctx' | 'ins'. */
  newKinds?: Array<"ctx" | "ins">
  /** Старт в старом файле (1-based) из заголовка @@ -l,s — для чистых вставок. */
  oldStart?: number
  /** Число старых строк из @@ -l,s (0 — чистая вставка). */
  oldCount?: number
}

export type PatchOperation =
  | { kind: "update"; path: string; moveTo?: string; hunks: PatchHunk[] }
  | { kind: "add"; path: string; lines: string[] }
  | { kind: "delete"; path: string }

const UPDATE_FILE_RE = /^\*\*\*\s+Update File:\s*(.+?)\s*$/
const ADD_FILE_RE = /^\*\*\*\s+Add File:\s*(.+?)\s*$/
const DELETE_FILE_RE = /^\*\*\*\s+Delete File:\s*(.+?)\s*$/
const MOVE_TO_RE = /^\*\*\*\s+Move to:\s*(.+?)\s*$/
const ANCHOR_RE = /^@@(.*)$/
const UNIFIED_OLD_RE = /^--- (\S+)(?:\t.*)?$/
const UNIFIED_NEW_RE = /^\+\+\+ (\S+)(?:\t.*)?$/
const UNIFIED_HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** Снимает a/ b/ префиксы unified diff (сохраняя абсолютные пути и /dev/null). */
function stripAbPrefix(value: string): string {
  if (value === "/dev/null" || value.startsWith("/")) return value
  return value.replace(/^[ab]\//, "")
}

function splitPatchLines(patch: string): string[] {
  return patch.split(/\r?\n/)
}

/** Разобрать строку ханка (' ' ctx / '-' del / '+' ins / '\' marker). */
function readHunkLines(
  lines: string[],
  start: number,
  oldLines: string[],
  newLines: string[],
  oldKinds?: Array<"ctx" | "del">,
  newKinds?: Array<"ctx" | "ins">,
): number {
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    if (UPDATE_FILE_RE.test(line) || ADD_FILE_RE.test(line) || DELETE_FILE_RE.test(line) || line === "*** End Patch" || ANCHOR_RE.test(line) || UNIFIED_OLD_RE.test(line) || UNIFIED_NEW_RE.test(line)) break
    if (line.startsWith(" ")) {
      oldLines.push(line.slice(1))
      newLines.push(line.slice(1))
      oldKinds?.push("ctx")
      newKinds?.push("ctx")
    } else if (line.startsWith("+")) {
      newLines.push(line.slice(1))
      newKinds?.push("ins")
    } else if (line.startsWith("-")) {
      oldLines.push(line.slice(1))
      oldKinds?.push("del")
    } else if (line === "") {
      // Снисхождение к моделям: пустая строка вместо " " (контекст-пустышка).
      oldLines.push("")
      newLines.push("")
      oldKinds?.push("ctx")
      newKinds?.push("ctx")
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file" — маркер, не содержимое.
    } else {
      throw new PreExecutionError(`apply_patch: строка без префикса ' '/'+'/'-' внутри ханка: ${JSON.stringify(line.slice(0, 80))}`)
    }
    i++
  }
  return i
}

/** Диалект A (Codex V4A). Обёртка Begin/End необязательна. */
function parseCodexPatch(lines: string[]): PatchOperation[] {
  const operations: PatchOperation[] = []
  let i = 0
  if (lines[i] === "*** Begin Patch") i++
  while (i < lines.length) {
    const line = lines[i]
    if (line === "*** End Patch") break
    if (line === "") { i++; continue }
    const update = UPDATE_FILE_RE.exec(line)
    if (update) {
      i++
      let moveTo: string | undefined
      if (i < lines.length) {
        const move = MOVE_TO_RE.exec(lines[i])
        if (move) { moveTo = move[1]; i++ }
      }
      const hunks: PatchHunk[] = []
      while (i < lines.length) {
        const current = lines[i]
        if (UPDATE_FILE_RE.test(current) || ADD_FILE_RE.test(current) || DELETE_FILE_RE.test(current) || current === "*** End Patch") break
        const anchor = ANCHOR_RE.exec(current)
        if (!anchor) throw new PreExecutionError(`apply_patch: ожидался заголовок ханка "@@", получено: ${JSON.stringify(current.slice(0, 80))}`)
        i++
        const oldLines: string[] = [], newLines: string[] = []
        const oldKinds: Array<"ctx" | "del"> = [], newKinds: Array<"ctx" | "ins"> = []
        i = readHunkLines(lines, i, oldLines, newLines, oldKinds, newKinds)
        hunks.push({ oldLines, newLines, oldKinds, newKinds })
      }
      if (!hunks.length) throw new PreExecutionError(`apply_patch: у Update File "${update[1]}" нет ни одного ханка @@`)
      operations.push({ kind: "update", path: update[1], moveTo, hunks })
      continue
    }
    const add = ADD_FILE_RE.exec(line)
    if (add) {
      i++
      const newLines: string[] = []
      // Add File: строки только '+' (или пустые — снисхождение).
      while (i < lines.length) {
        const current = lines[i]
        if (UPDATE_FILE_RE.test(current) || ADD_FILE_RE.test(current) || DELETE_FILE_RE.test(current) || current === "*** End Patch" || ANCHOR_RE.test(current)) break
        if (current.startsWith("+")) newLines.push(current.slice(1))
        else if (current === "") newLines.push("")
        else if (current.startsWith("\\")) { /* маркер */ }
        else throw new PreExecutionError(`apply_patch: строка без '+' в Add File "${add[1]}": ${JSON.stringify(current.slice(0, 80))}`)
        i++
      }
      operations.push({ kind: "add", path: add[1], lines: newLines })
      continue
    }
    const del = DELETE_FILE_RE.exec(line)
    if (del) {
      operations.push({ kind: "delete", path: del[1] })
      i++
      continue
    }
    throw new PreExecutionError(`apply_patch: не распознанная строка патча: ${JSON.stringify(line.slice(0, 80))}`)
  }
  return operations
}

/** Диалект B (стандартный unified diff). */
function parseUnifiedDiff(lines: string[]): PatchOperation[] {
  const operations: PatchOperation[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const old = UNIFIED_OLD_RE.exec(line)
    if (!old) {
      if (line === "" || line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("new file mode") || line.startsWith("deleted file mode") || line.startsWith("similarity index") || line.startsWith("rename from") || line.startsWith("rename to") || line.startsWith("\\")) { i++; continue }
      throw new PreExecutionError(`apply_patch: не распознанная строка unified diff: ${JSON.stringify(line.slice(0, 80))}`)
    }
    const next = i + 1 < lines.length ? UNIFIED_NEW_RE.exec(lines[i + 1]) : null
    if (!next) throw new PreExecutionError("apply_patch: заголовок --- без парного +++")
    const oldPath = stripAbPrefix(old[1])
    const newPath = stripAbPrefix(next[1])
    i += 2
    if (oldPath === "/dev/null") {
      const newLines: string[] = []
      while (i < lines.length && !UNIFIED_OLD_RE.test(lines[i])) {
        const hunk = UNIFIED_HUNK_RE.exec(lines[i])
        if (!hunk) {
          if (lines[i].startsWith("+")) newLines.push(lines[i].slice(1))
          else if (lines[i] === "") newLines.push("")
          else if (lines[i].startsWith("\\")) { /* маркер */ }
          else throw new PreExecutionError(`apply_patch: строка без '+' в добавлении файла ${newPath}: ${JSON.stringify(lines[i].slice(0, 80))}`)
          i++
          continue
        }
        i++
        const add: string[] = []
        i = readHunkLines(lines, i, [], add)
        newLines.push(...add)
      }
      operations.push({ kind: "add", path: newPath, lines: newLines })
      continue
    }
    if (newPath === "/dev/null") {
      // Удаление: ханки пропускаем (содержимое не важно).
      while (i < lines.length && !UNIFIED_OLD_RE.test(lines[i])) i++
      operations.push({ kind: "delete", path: oldPath })
      continue
    }
    const hunks: PatchHunk[] = []
    while (i < lines.length && !UNIFIED_OLD_RE.test(lines[i])) {
      const hunk = UNIFIED_HUNK_RE.exec(lines[i])
      if (!hunk) {
        if (lines[i] === "" || lines[i].startsWith("\\") || lines[i].startsWith("diff --git") || lines[i].startsWith("index ")) { i++; continue }
        throw new PreExecutionError(`apply_patch: ожидался ханк @@, получено: ${JSON.stringify(lines[i].slice(0, 80))}`)
      }
      i++
      const oldLines: string[] = [], newLines: string[] = []
      const oldKinds: Array<"ctx" | "del"> = [], newKinds: Array<"ctx" | "ins"> = []
      i = readHunkLines(lines, i, oldLines, newLines, oldKinds, newKinds)
      hunks.push({ oldLines, newLines, oldKinds, newKinds, oldStart: Number(hunk[1]), oldCount: hunk[2] === undefined ? 1 : Number(hunk[2]) })
    }
    if (!hunks.length) throw new PreExecutionError(`apply_patch: у файла ${oldPath} нет ни одного ханка @@`)
    operations.push({ kind: "update", path: oldPath, moveTo: newPath !== oldPath ? newPath : undefined, hunks })
  }
  return operations
}

export function parsePatch(patch: string): PatchOperation[] {
  if (typeof patch !== "string" || !patch.trim()) throw new PreExecutionError("apply_patch: пустой патч")
  if (patch.length > MAX_PATCH_CHARS) throw new PreExecutionError(`apply_patch: патч больше ${MAX_PATCH_CHARS.toLocaleString("ru-RU")} символов`)
  const lines = splitPatchLines(patch)
  const codex = lines.some(line => line === "*** Begin Patch" || UPDATE_FILE_RE.test(line) || ADD_FILE_RE.test(line) || DELETE_FILE_RE.test(line))
  const operations = codex ? parseCodexPatch(lines) : parseUnifiedDiff(lines)
  if (!operations.length) throw new PreExecutionError("apply_patch: в патче нет ни одной операции над файлами")
  return operations
}

/* ------------------------------------------------------------------------- *
 * Планировщик: все ханки рассчитываются в памяти ДО первой записи.           *
 * ------------------------------------------------------------------------- */

export interface PatchIO {
  read(filePath: string): string
  exists(filePath: string): boolean
  realpath(filePath: string): string
  write(filePath: string, content: string): void
  remove(filePath: string): void
}

const defaultIO: PatchIO = {
  read: p => fsSync.readFileSync(p, "utf8"),
  exists: p => fsSync.existsSync(p),
  realpath: p => fsSync.realpathSync(p),
  write: (p, content) => fsSync.writeFileSync(p, content, "utf8"),
  remove: p => fsSync.rmSync(p, { force: true }),
}

export interface PlannedFile {
  kind: "update" | "add" | "delete"
  /** Абсолютный путь цели (для update — исходный, при moveTo пишем в moveTo). */
  absolute: string
  /** Абсолютный путь записи (moveTo для переименования). */
  target: string
  hunks: number
  /** Новое содержимое (update/add); отсутствует у delete. */
  content?: string
  /**
   * ARCH7 7.1: изменённые участки в НОВОМ файле (1-based, включительно),
   * по ханкам после сдвига предыдущими; [n, n-1] — чистое удаление перед строкой n.
   * Заменяет методику post-patch-status: диапазоны отдаются в ответе одной строкой.
   */
  ranges?: Array<[number, number]>
}

export interface PlanContext {
  cwd: string
  allowedDirectories: string[]
  dirsEnforced: boolean
  io?: PatchIO
}

/** Нормализация строки для допуска по пробелам (построчно, как edit-tolerance). */
function looseLine(line: string): string {
  return line.replace(/[ \t]+/g, " ").trimEnd()
}

/** Ведущая серия пробелов/табов строки. */
function leadingWs(line: string): string {
  return /^[ \t]*/.exec(line)![0]
}

/** Сдвиг ведущего отступа на дельту (в символах) с сохранением профиля
 *  пробелов файла. ТЗ-4 (аудит c6, N-03): при loose-совпадении ханка модель
 *  могла прислать строки с меньшим/большим отступом — вставляем их «как есть»
 *  только при точном совпадении; при допуске переносим дельту индентации
 *  первой непустой контекстной строки (методика Aider / Cursor fuzzy-apply). */
function shiftIndent(line: string, delta: number, fileWs: string): string {
  if (!line || delta === 0) return line
  if (delta > 0) {
    const add = fileWs.length >= delta ? fileWs.slice(fileWs.length - delta) : " ".repeat(delta)
    return add + line
  }
  const cut = Math.min(-delta, leadingWs(line).length)
  return line.slice(cut)
}

export interface HunkMatch {
  at: number
  /** Построчные дельты индентации (символы): ведущий отступ файла минус отступ ханка. */
  deltas: number[]
  /** Образцы ведущих пробелов файла (для сдвига вставок). */
  wsSamples: string[]
}

/**
 * Позиция ханка в файле: точное построчное совпадение (CRLF/LF нормализованы),
 * затем — единственное совпадение по нормализации пробельных серий.
 * 0 или ≥ 2 кандидатов — PreExecutionError. При loose-совпадении заодно
 * вычисляется дельта ведущего отступа (N-03).
 */
function matchHunk(fileName: string, fileLines: string[], hunk: PatchHunk, hunkIndex: number): HunkMatch {
  const norm = fileLines.map(line => line.replace(/\r$/, ""))
  const old = hunk.oldLines.map(line => line.replace(/\r$/, ""))
  const zeros = () => ({ deltas: old.map(() => 0), wsSamples: old.map(() => "") })
  if (!old.length) {
    // Чистая вставка: позиция — из @@ -l,0 (вставка ПОСЛЕ строки l; 0 — в начало).
    if (hunk.oldStart === undefined) throw new PreExecutionError(`apply_patch: ханк #${hunkIndex + 1} файла ${fileName} без контекста и без позиции @@ — точка вставки не определена`)
    const at = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1
    return { at: Math.max(0, Math.min(at, norm.length)), ...zeros() }
  }
  const exact: number[] = []
  for (let i = 0; i + old.length <= norm.length; i++) {
    let ok = true
    for (let k = 0; k < old.length; k++) if (norm[i + k] !== old[k]) { ok = false; break }
    if (ok) exact.push(i)
  }
  if (exact.length === 1) return { at: exact[0], ...zeros() }
  if (exact.length >= 2) throw new PreExecutionError(`apply_patch: неоднозначный ханк #${hunkIndex + 1} файла ${fileName} — совпадение на строках ${exact.slice(0, 5).map(l => l + 1).join(", ")}${exact.length > 5 ? "…" : ""}; добавь больше контекстных строк`)
  const loose: number[] = []
  const looseOld = old.map(looseLine)
  for (let i = 0; i + old.length <= norm.length; i++) {
    let ok = true
    for (let k = 0; k < old.length; k++) if (looseLine(norm[i + k]) !== looseOld[k]) { ok = false; break }
    if (ok) loose.push(i)
  }
  if (loose.length === 1) {
    // N-03: построчные дельты отступа (fileWs − hunkWs) по непустым строкам.
    const deltas: number[] = []
    const wsSamples: string[] = []
    for (let k = 0; k < old.length; k++) {
      if (old[k].trim()) {
        wsSamples.push(leadingWs(norm[loose[0] + k]))
        deltas.push(wsSamples[k].length - leadingWs(old[k]).length)
      } else {
        wsSamples.push("")
        deltas.push(0)
      }
    }
    return { at: loose[0], deltas, wsSamples }
  }
  if (loose.length >= 2) throw new PreExecutionError(`apply_patch: неоднозначный ханк #${hunkIndex + 1} (допуск по пробелам) файла ${fileName} — совпадение на строках ${loose.slice(0, 5).map(l => l + 1).join(", ")}${loose.length > 5 ? "…" : ""}; добавь больше контекстных строк`)
  throw new PreExecutionError(`apply_patch: ханк #${hunkIndex + 1} файла ${fileName} не найден — контекст не совпадает: ${JSON.stringify(old[0].slice(0, 80))}`)
}

/**
 * N-03: перенос дельт индентации на новые строки ханка. Контекстные строки
 * получают СВОЮ дельту (в точности восстанавливая строку файла), вставки —
 * дельту заменяемого удаления, чистые вставки — ближайшего контекста.
 * Для ручных хунков без видов строк — единая дельта (максимум по непустым).
 */
function shiftNewLines(hunk: PatchHunk, match: HunkMatch): string[] {
  if (!match.deltas.some(delta => delta !== 0)) return hunk.newLines
  const { deltas, wsSamples } = match
  const oldKinds = hunk.oldKinds
  const newKinds = hunk.newKinds
  if (!oldKinds || !newKinds || oldKinds.length !== hunk.oldLines.length || newKinds.length !== hunk.newLines.length) {
    let best = 0, ws = ""
    for (let k = 0; k < hunk.oldLines.length; k++) {
      if (!hunk.oldLines[k].trim()) continue
      if (deltas[k] > best) { best = deltas[k]; ws = wsSamples[k] }
    }
    return best ? hunk.newLines.map(line => shiftIndent(line, best, ws)) : hunk.newLines
  }
  const out: string[] = []
  let i = 0
  let lastDelta = 0, lastWs = ""
  for (let j = 0; j < hunk.newLines.length; j++) {
    if (newKinds[j] === "ctx") {
      while (i < oldKinds.length && oldKinds[i] !== "ctx") i++
      const d = i < deltas.length ? deltas[i] : lastDelta
      const ws = i < wsSamples.length ? wsSamples[i] : lastWs
      out.push(shiftIndent(hunk.newLines[j], d, ws))
      lastDelta = d
      lastWs = ws
      i++
      continue
    }
    if (i < oldKinds.length && oldKinds[i] === "del") {
      out.push(shiftIndent(hunk.newLines[j], deltas[i], wsSamples[i]))
      i++
      continue
    }
    if (j > 0) {
      out.push(shiftIndent(hunk.newLines[j], lastDelta, lastWs))
      continue
    }
    let d = 0, ws = ""
    for (let k = i; k < hunk.oldLines.length; k++) {
      if (!hunk.oldLines[k].trim()) continue
      d = deltas[k]; ws = wsSamples[k]
      break
    }
    out.push(shiftIndent(hunk.newLines[j], d, ws))
  }
  return out
}

/** Проверка пути: внутри allowedDirectories и без симлинка наружу.
 * ТЗ-АРХ-1 §3.8: делегируется AtomicFileWriter.resolveGuardedCreatePath —
 * для НЕсуществующих путей (Add File / Move to) резолвится realpathSync
 * ближайшего существующего родительского каталога (symlink-обход). */
function guardPath(raw: string, ctx: PlanContext, io: PatchIO, label: string): string {
  return resolveGuardedCreatePath(raw, ctx.dirsEnforced ? ctx.allowedDirectories : [], {
    cwd: ctx.cwd,
    exists: io.exists,
    realpath: io.realpath,
    errorPrefix: "apply_patch",
    errorLabel: label,
  })
}

/** Транзакционный план: рассчитать все ханки всех файлов ДО первой записи. */
export function planPatch(operations: PatchOperation[], ctx: PlanContext): PlannedFile[] {
  const io = ctx.io ?? defaultIO
  const planned: PlannedFile[] = []
  const seen = new Map<string, string>()
  for (const operation of operations) {
    if (seen.has(operation.path)) throw new PreExecutionError(`apply_patch: файл "${operation.path}" встречается в патче дважды`)
    seen.set(operation.path, operation.kind)
    const absolute = guardPath(operation.path, ctx, io, "файла")
    if (operation.kind === "delete") {
      if (!io.exists(absolute)) throw new PreExecutionError(`apply_patch: файл для удаления не найден: ${operation.path}`)
      planned.push({ kind: "delete", absolute, target: absolute, hunks: 0 })
      continue
    }
    if (operation.kind === "add") {
      if (io.exists(absolute)) throw new PreExecutionError(`apply_patch: Add File — файл уже существует: ${operation.path} (для правки используй Update File)`)
      planned.push({ kind: "add", absolute, target: absolute, hunks: 1, content: `${operation.lines.join("\n")}${operation.lines.length ? "\n" : ""}`, ranges: operation.lines.length ? [[1, operation.lines.length]] : [] })
      continue
    }
    // update
    if (!io.exists(absolute)) throw new PreExecutionError(`apply_patch: файл не найден: ${operation.path}`)
    if (operation.moveTo && operation.moveTo === operation.path) throw new PreExecutionError(`apply_patch: Move to совпадает с исходным путём (${operation.path})`)
    const target = operation.moveTo ? guardPath(operation.moveTo, ctx, io, "Move to") : absolute
    let original: string
    try {
      original = io.read(absolute)
    } catch (error) {
      throw new PreExecutionError(`apply_patch: не удалось прочитать ${operation.path}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (original.length > MAX_FILE_CHARS) throw new PreExecutionError(`apply_patch: файл ${operation.path} больше ${MAX_FILE_CHARS.toLocaleString("ru-RU")} символов`)
    const eol = original.includes("\r\n") ? "\r\n" : "\n"
    const hadTrailingNewline = /\r?\n$/.test(original)
    const fileLines = original.split(/\r?\n/)
    if (hadTrailingNewline) fileLines.pop()
    // Ханки позиционируются и проверяются на перекрытие.
    const positioned = operation.hunks.map((hunk, index) => {
      const match = matchHunk(operation.path, fileLines, hunk, index)
      // N-03: при loose-совпадении переносим построчные дельты индентации.
      const newLines = shiftNewLines(hunk, match)
      return { index, at: match.at, hunk: { ...hunk, newLines } }
    }).sort((a, b) => a.at - b.at)
    let cursor = -1
    for (const item of positioned) {
      if (item.at < cursor) throw new PreExecutionError(`apply_patch: ханки #${item.index + 1} файла ${operation.path} перекрываются`)
      cursor = item.at + item.hunk.oldLines.length
    }
    const result = fileLines.slice()
    for (let n = positioned.length - 1; n >= 0; n--) {
      const { at, hunk } = positioned[n]
      result.splice(at, hunk.oldLines.length, ...hunk.newLines)
    }
    // Участки нового файла: старт ханка сдвигается суммой (new − old) предыдущих ханков.
    const ranges: Array<[number, number]> = []
    let shift = 0
    for (const { at, hunk } of positioned) {
      const start = at + shift + 1
      ranges.push([start, start + hunk.newLines.length - 1])
      shift += hunk.newLines.length - hunk.oldLines.length
    }
    planned.push({
      kind: "update",
      absolute,
      target,
      hunks: operation.hunks.length,
      content: result.length ? `${result.join(eol)}${hadTrailingNewline ? eol : ""}` : "",
      ranges,
    })
  }
  return planned
}

export interface ApplyPatchResult {
  files: Array<{ path: string; action: "updated" | "added" | "deleted" | "moved"; hunks: number; ranges: Array<[number, number]> }>
}

/** «строки 12–20, 41; удаление перед строкой 7» — одна строка ответа на файл (ARCH7 7.1). */
export function formatPatchRanges(ranges: ReadonlyArray<readonly [number, number]>): string {
  const shown = ranges.slice(0, 8)
  const spans = shown.filter(([from, to]) => to >= from).map(([from, to]) => from === to ? `${from}` : `${from}–${to}`)
  const removals = shown.filter(([from, to]) => to < from).map(([from]) => `${from}`)
  const parts = [spans.length ? `строки ${spans.join(", ")}` : "", removals.length ? `удаление перед строкой ${removals.join(", ")}` : ""].filter(Boolean)
  return parts.length ? `${parts.join("; ")}${ranges.length > shown.length ? "; …" : ""}` : ""
}

export interface ApplyPatchOptions {
  allowedDirectories: string[]
  dirsEnforced: boolean
  /** ТЗ-4 (аудит c6, N-01): база по умолчанию для относительных путей патча —
   *  каталог ПРОЕКТА чата (browserPanelContext.projectDir), а не первый
   *  разрешённый каталог: при 2+ проектах патч раньше попадал в чужой. */
  defaultCwd?: string
  io?: PatchIO
}

/** Применить патч атомарно: план (все проверки) → запись. */
export function applyPatch(args: Record<string, unknown>, opts: ApplyPatchOptions): ApplyPatchResult {
  const patch = typeof args.patch === "string" ? args.patch : ""
  if (!patch) throw new PreExecutionError('apply_patch: требуется параметр "patch"')
  const cwdRaw = typeof args.cwd === "string" && args.cwd ? args.cwd : opts.defaultCwd ?? opts.allowedDirectories[0] ?? process.cwd()
  const cwd = path.resolve(cwdRaw)
  if (opts.dirsEnforced && !isPathAllowed(cwd, opts.allowedDirectories)) throw new PreExecutionError(`apply_patch: cwd "${cwdRaw}" вне разрешённых директорий`)
  const operations = parsePatch(patch)
  const planned = planPatch(operations, { cwd, allowedDirectories: opts.allowedDirectories, dirsEnforced: opts.dirsEnforced, io: opts.io })
  const io = opts.io ?? defaultIO
  // Все проверки пройдены — пишем. Порядок: новые содержимое, затем удаления/переименования.
  for (const file of planned) {
    if (file.kind === "delete") continue
    io.write(file.target, file.content ?? "")
  }
  for (const file of planned) {
    if (file.kind === "delete") io.remove(file.absolute)
    else if (file.target !== file.absolute) io.remove(file.absolute)
  }
  return {
    files: planned.map(file => ({
      path: file.target,
      action: file.kind === "update" ? (file.target !== file.absolute ? "moved" : "updated") : file.kind === "add" ? "added" : "deleted",
      hunks: file.hunks,
      ranges: file.ranges ?? [],
    })),
  }
}

/** Схема инструмента (группа SYSTEM, включён по умолчанию, как grep_files). */
export function buildApplyPatchTool(): ExposedTool {
  return {
    name: APPLY_PATCH_TOOL_NAME,
    description:
      "Apply a multi-file patch in ONE call (Codex *** Begin Patch format or standard unified diff). " +
      "Sections: '*** Update File: <path>' with @@ hunks (' ' context, '-' remove, '+' add), optional '*** Move to: <newPath>'; " +
      "'*** Add File: <path>' with '+' lines; '*** Delete File: <path>'. Atomic: if any hunk fails to match " +
      "or any path is outside allowed roots, NO file is changed. Prefer this over multiple edit_file calls for " +
      "multi-line and multi-file edits — no JSON escaping of the code.",
    inputSchema: {
      type: "object",
      properties: {
        patch: {
          type: "string",
          description:
            "Patch text: '*** Begin Patch\\n*** Update File: path\\n@@ context\\n-old\\n+new\\n*** End Patch' or a unified diff (--- a/path, +++ b/path, @@ -1,3 +1,3 @@)",
        },
        cwd: { type: "string", description: "Optional base directory inside allowed roots (default: the current project directory)" },
      },
      required: ["patch"],
    },
  }
}
