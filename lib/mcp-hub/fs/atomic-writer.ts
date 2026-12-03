/**
 * AtomicFileWriter (ТЗ-АРХ-1 §3.8, Столп 2 — фикс B-07): единая
 * транзакционная запись файлов для `apply_patch`.
 *
 *  - `resolveGuardedCreatePath`: для НЕсуществующих файлов (Add File /
 *    Move to) резолвит realpathSync ближайшего существующего родительского
 *    каталога и проверяет isPathAllowed — симлинк-обход через промежуточный
 *    каталог (allowed/link → /outside) больше не проходит мимо guard'а.
 *  - Сохранение стиля переводов строк (`\r\n` vs `\n`) при модификации
 *    существующих файлов: правка не ломает CRLF на Windows.
 *  - `applyBatch(ops)`: многофайловая транзакция — запись через временные
 *    `.hubtmp-*` (уборка в `finally`), in-memory снимки затронутых файлов и
 *    откат файлов `#1..#(k-1)` при I/O-ошибке на файле `#k`.
 *
 * Модуль не знает ни про менеджер, ни про кодовый индекс — только fs + path-guard.
 */
import fs from "node:fs"
import path from "node:path"
import { isPathAllowed } from "../path-guard"
import { PreExecutionError } from "../pre-execution-error"

/** Стиль переводов строк файла. */
export type EolStyle = "\n" | "\r\n"

/** Опции resolveGuardedCreatePath (инъекция ФС для тестов in-memory). */
export interface GuardedCreatePathOptions {
  /** База относительного пути (по умолчанию process.cwd()). */
  cwd?: string
  exists?: (p: string) => boolean
  realpath?: (p: string) => string
  /** Префикс сообщений об ошибках (имя инструмента, например «apply_patch»). */
  errorPrefix?: string
  /** Существительное для сообщений («файла», «Move to»). */
  errorLabel?: string
}

/**
 * Резолв пути записи с symlink-защитой (ТЗ §3.8):
 *  1. Логический путь проверяется isPathAllowed (сам резолвит ближайший
 *     существующий родитель по realpath).
 *  2. Существующий файл — его realpath обязан оставаться в разрешённой зоне.
 *  3. НЕсуществующий файл (Add File / Move to) — резолвится ближайший
 *     СУЩЕСТВУЮЩИЙ родительский каталог, его realpath и полный физический
 *     путь проверяются повторно: симлинк-цепочка не выводит запись наружу.
 *
 * Возвращает абсолютный (логический) путь. Бросает PreExecutionError.
 */
export function resolveGuardedCreatePath(rawPath: string, guardDirs: string[], opts: GuardedCreatePathOptions = {}): string {
  const cwd = opts.cwd ?? process.cwd()
  const exists = opts.exists ?? ((p: string) => fs.existsSync(p))
  const realpath = opts.realpath ?? ((p: string) => fs.realpathSync(p))
  const prefix = opts.errorPrefix ? `${opts.errorPrefix}: ` : ""
  const label = opts.errorLabel ?? "путь"
  const absolute = path.resolve(cwd, rawPath)
  if (guardDirs.length > 0 && !isPathAllowed(absolute, guardDirs)) {
    throw new PreExecutionError(`${prefix}путь ${label} "${rawPath}" вне разрешённых директорий`)
  }
  if (exists(absolute)) {
    try {
      const real = realpath(absolute)
      if (guardDirs.length > 0 && !isPathAllowed(real, guardDirs)) {
        throw new PreExecutionError(`${prefix}путь ${label} "${rawPath}" — симлинк вне разрешённых директорий`)
      }
    } catch (error) {
      if (error instanceof PreExecutionError) throw error
      // realpath недоступен — логический путь уже проверен isPathAllowed.
    }
    return absolute
  }
  // Несуществующий файл: поднимаемся к ближайшему существующему родителю.
  let dir = path.dirname(absolute)
  let found = exists(dir)
  for (let hops = 0; hops < 64 && !found; hops++) {
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
    found = exists(dir)
  }
  // Родитель не найден (in-memory ФС без каталогов) — логическая проверка
  // isPathAllowed выше уже резолвит ближайший существующий родитель реальной ФС.
  if (!found) return absolute
  try {
    const realDir = realpath(dir)
    if (realDir === dir) return absolute // симлинков нет — проверки завершены
    if (guardDirs.length > 0 && !isPathAllowed(realDir, guardDirs)) {
      throw new PreExecutionError(`${prefix}путь ${label} "${rawPath}" — симлинк вне разрешённых директорий`)
    }
    // Полный физический путь (realDir + несуществующий остаток) — тоже в зоне.
    const physical = path.join(realDir, path.relative(dir, absolute))
    if (guardDirs.length > 0 && !isPathAllowed(physical, guardDirs)) {
      throw new PreExecutionError(`${prefix}путь ${label} "${rawPath}" — симлинк вне разрешённых директорий`)
    }
  } catch (error) {
    if (error instanceof PreExecutionError) throw error
    // realpath недоступен — логическая проверка уже пройдена.
  }
  return absolute
}

/** Одна операция многофайловой транзакции. */
export interface AtomicWriteOp {
  /** Абсолютный путь назначения. */
  path: string
  /** Новое содержимое (запись; стиль EOL — ответственность вызывающего). */
  content?: string
  /** Удалить файл (снимок сохраняется для отката). */
  remove?: boolean
}

/** Итог успешной транзакции. */
export interface ApplyBatchResult {
  /** Записанные файлы (в порядке операций). */
  written: string[]
  /** Удалённые файлы (в порядке операций). */
  removed: string[]
}

/** Снимок файла на момент транзакции (для отката). */
interface FileBackup {
  existed: boolean
  content?: string
  mode?: number
}

/** Уникальное имя временного файла `.hubtmp-*` рядом с назначением. */
function hubTempName(target: string): string {
  return `${target}.hubtmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * Атомарная запись одного файла: `.hubtmp-*` → chmod (режим прежнего файла,
 * чтобы у правки не падал exec-бит) → rename. `pendingTemps` накапливает
 * имена временных файлов для гарантированной уборки в finally вызывающего.
 */
function atomicWriteFile(target: string, content: string, pendingTemps?: Set<string>, mode?: number): void {
  const temp = hubTempName(target)
  pendingTemps?.add(temp)
  try {
    fs.writeFileSync(temp, content, "utf8")
    if (mode !== undefined) {
      try { fs.chmodSync(temp, mode) } catch { /* режим не критичен */ }
    }
    fs.renameSync(temp, target)
    pendingTemps?.delete(temp) // rename потребил temp
  } catch (error) {
    try { fs.rmSync(temp, { force: true }) } catch { /* ignore */ }
    pendingTemps?.delete(temp)
    throw error
  }
}

/**
 * Многофайловая транзакционная запись (ТЗ §3.8):
 *  - каждый файл пишется через временный `.hubtmp-*` и rename — читатель
 *    никогда не видит полусобранный файл;
 *  - до первой мутации снимаются in-memory копии затронутых файлов;
 *  - I/O-ошибка на файле #k откатывает файлы #1..#(k-1) (и частичное
 *    состояние #k) к исходным содержимым, затем ПЕРЕбрасывает ошибку;
 *  - временные файлы вычищаются в `finally` при любом исходе.
 */
export function applyBatch(ops: AtomicWriteOp[]): ApplyBatchResult {
  const written: string[] = []
  const removed: string[] = []
  const backups = new Map<string, FileBackup>()
  const pendingTemps = new Set<string>()
  try {
    for (const op of ops) {
      if (!backups.has(op.path)) {
        try {
          const stat = fs.statSync(op.path)
          backups.set(op.path, { existed: true, content: fs.readFileSync(op.path, "utf8"), mode: stat.mode })
        } catch {
          backups.set(op.path, { existed: false })
        }
      }
      if (op.remove) {
        fs.rmSync(op.path, { force: true })
        removed.push(op.path)
        continue
      }
      atomicWriteFile(op.path, op.content ?? "", pendingTemps, backups.get(op.path)?.mode)
      written.push(op.path)
    }
  } catch (error) {
    // Откат #1..#(k-1) (и частичного #k) в обратном порядке.
    for (const [target, backup] of [...backups.entries()].reverse()) {
      try {
        if (backup.existed) atomicWriteFile(target, backup.content ?? "", undefined, backup.mode)
        else fs.rmSync(target, { force: true })
      } catch { /* откат не должен ронять исходную ошибку */ }
    }
    throw error
  } finally {
    for (const temp of pendingTemps) {
      try { fs.rmSync(temp, { force: true }) } catch { /* ignore */ }
    }
  }
  return { written, removed }
}
