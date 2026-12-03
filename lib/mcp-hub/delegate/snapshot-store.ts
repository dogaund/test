/**
 * ДЕ25: хранилище baseline-снапшотов файлов, тронутых задачей делегирования.
 *
 * ПОЧЕМУ БАЙТЫ, А НЕ ОБРАТНЫЙ ПАТЧ. Построчный reverse-patch на серию правок
 * одного файла хрупок: перекрытия, сдвиг номеров строк, чужие изменения между
 * правками. Поэтому снимаем ПОЛНЫЙ слепок один раз — при первом касании файла в
 * рамках задачи — и откат делаем записью этих байтов обратно. Результат не
 * зависит ни от числа правок, ни от их порядка, ни от корректности диффа.
 *
 * ПОЧЕМУ НЕ В JSON ПУЛА. Байты файла бывают в сотни килобайт; пул задач —
 * компактный JSON, который перечитывается целиком. Поэтому байты живут в
 * `.mcp-hub-cache/snapshots/<taskId>/`, а в пуле остаётся только журнал правок.
 *
 * ВРЕМЯ ЖИЗНИ. Снапшоты живут ровно столько, сколько задача живёт в пуле
 * (MAX_FINISHED = 20): откат по команде возможен, пока задача видна. При
 * вытеснении задачи каталог удаляется через onEvict.
 */

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { getCacheDir } from "../cache-dir"
import { diffLines, type FileBaseline, type LineDiff, type RestoreResult } from "./file-edits"

/** Отпечаток состояния файла — для safety-valve «менялся ли файл снаружи». */
interface Fingerprint {
  size: number
  mtimeMs: number
}

interface IndexEntry extends FileBaseline {
  /**
   * Отпечаток файла на момент, когда мы последний раз видели его своим
   * (снимается при расчёте диффа для отчёта). Если при откате отпечаток НЕ
   * совпадает — файл меняли после нас, откат отменяется.
   */
  finalFingerprint?: Fingerprint
  /** Файл уже откатывали — повторный откат идемпотентен. */
  restored?: boolean
  /**
   * Ревизия c8 (N-02, хвост): абсолютный путь файла на момент снятия baseline.
   * Откат/дифф из контекстов БЕЗ каталога проекта (кнопка отката в UI,
   * отчёты делегирования) резолвят относительный путь иначе — по process.cwd()
   * — и раньше «не находили» файл, который правился от projectDir. Сохранённый
   * здесь путь — авторитетный: он совпадает с базой, к которой писался патч.
   */
  absPath?: string
}

interface TaskIndex {
  entries: IndexEntry[]
}

/** Больше этого размера baseline не сохраняем: откат крупных бинарников не наша задача. */
const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024

export class SnapshotStore {
  /** Резолвится лениво: env кэш-каталога может меняться в тестах. */
  private root(): string {
    return path.join(getCacheDir(), "snapshots")
  }

  private taskDir(taskId: string): string {
    // Идентификатор задачи генерируется хабом, но в путь пускаем только
    // безопасные символы — путь не должен зависеть от формата чужого id.
    const safe = taskId.replace(/[^a-zA-Z0-9_-]/g, "_")
    return path.join(this.root(), safe)
  }

  private indexFile(taskId: string): string {
    return path.join(this.taskDir(taskId), "index.json")
  }

  private readIndex(taskId: string): TaskIndex {
    try {
      const raw = fs.readFileSync(this.indexFile(taskId), "utf8")
      const parsed = JSON.parse(raw) as TaskIndex
      if (Array.isArray(parsed?.entries)) return parsed
    } catch {
      // Индекса нет либо он битый — считаем, что снапшотов у задачи нет.
    }
    return { entries: [] }
  }

  private writeIndex(taskId: string, index: TaskIndex): void {
    const dir = this.taskDir(taskId)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = path.join(dir, `index.json.tmp-${process.pid}`)
    fs.writeFileSync(tmp, JSON.stringify(index), "utf8")
    fs.renameSync(tmp, this.indexFile(taskId))
  }

  private static refFor(displayPath: string): string {
    return `${crypto.createHash("sha1").update(displayPath).digest("hex")}.bin`
  }

  private static fingerprint(absPath: string): Fingerprint | null {
    try {
      const st = fs.statSync(absPath)
      return { size: st.size, mtimeMs: st.mtimeMs }
    } catch {
      return null
    }
  }

  /** Снят ли уже baseline для этого файла в рамках задачи. */
  has(taskId: string, displayPath: string): boolean {
    return this.readIndex(taskId).entries.some((e) => e.path === displayPath)
  }

  get(taskId: string, displayPath: string): FileBaseline | null {
    return this.readIndex(taskId).entries.find((e) => e.path === displayPath) ?? null
  }

  list(taskId: string): FileBaseline[] {
    return this.readIndex(taskId).entries
  }

  /**
   * Снимает baseline ОДИН раз на файл за задачу.
   *
   * `absPath === null` — путь не резолвится в локальный файл (удалённый
   * MCP-сервер либо путь вне разрешённых каталогов): запись в индексе всё равно
   * появляется, но с `local: false`, чтобы отчёт честно сказал
   * «откат недоступен» вместо молчания.
   */
  capture(taskId: string, displayPath: string, absPath: string | null): FileBaseline {
    const index = this.readIndex(taskId)
    const existing = index.entries.find((e) => e.path === displayPath)
    // Идемпотентность — суть механизма: baseline обязан остаться от ПЕРВОГО
    // касания, иначе вторая правка перетёрла бы точку возврата первой.
    if (existing) return existing

    let entry: IndexEntry
    if (!absPath) {
      entry = { path: displayPath, existedBefore: false, baselineRef: null, local: false, capturedAt: Date.now() }
    } else {
      let bytes: Buffer | null = null
      let existedBefore = false
      try {
        const st = fs.statSync(absPath)
        if (st.isFile()) {
          existedBefore = true
          if (st.size <= SNAPSHOT_MAX_BYTES) bytes = fs.readFileSync(absPath)
        }
      } catch {
        // Файла нет — правка его создаёт, откат означает удаление.
        existedBefore = false
      }
      if (existedBefore && bytes === null) {
        // Файл есть, но слишком крупный: откат честно недоступен.
        entry = { path: displayPath, existedBefore: true, baselineRef: null, local: false, capturedAt: Date.now() }
      } else {
        let ref: string | null = null
        if (bytes) {
          ref = SnapshotStore.refFor(displayPath)
          const dir = this.taskDir(taskId)
          fs.mkdirSync(dir, { recursive: true })
          const tmp = path.join(dir, `${ref}.tmp-${process.pid}`)
          fs.writeFileSync(tmp, bytes)
          fs.renameSync(tmp, path.join(dir, ref))
        }
        entry = { path: displayPath, existedBefore, baselineRef: ref, local: true, capturedAt: Date.now(), absPath }
      }
    }
    index.entries.push(entry)
    this.writeIndex(taskId, index)
    return entry
  }

  /** Содержимое baseline как текст (для диффа). null — байтов нет. */
  readBaselineText(taskId: string, displayPath: string): string | null {
    const entry = this.get(taskId, displayPath)
    if (!entry) return null
    if (!entry.existedBefore) return ""
    if (!entry.baselineRef) return null
    try {
      return fs.readFileSync(path.join(this.taskDir(taskId), entry.baselineRef), "utf8")
    } catch {
      return null
    }
  }

  /**
   * Запоминает отпечаток файла как «наш последний известный» — вызывается при
   * расчёте диффа для отчёта, то есть сразу после работы воркера. Дальше откат
   * сможет отличить «файл как мы оставили» от «файл переписали после нас».
   */
  stampFinal(taskId: string, displayPath: string, absPath: string | null): void {
    if (!absPath) return
    const index = this.readIndex(taskId)
    const entry = index.entries.find((e) => e.path === displayPath)
    if (!entry) return
    const fp = SnapshotStore.fingerprint(absPath)
    entry.finalFingerprint = fp ?? undefined
    this.writeIndex(taskId, index)
  }

  /**
   * Откат одного файла к baseline.
   *
   * Safety-valve: если отпечаток разошёлся с запомненным, файл меняли после нас
   * — не трогаем и возвращаем `skipped_changed_externally`. Когда отпечатка нет
   * (диффа не считали), откат выполняется: внешнее изменение недоказуемо, а
   * осиротевшая правка вреднее.
   */
  restore(taskId: string, displayPath: string, absPath: string | null): RestoreResult {
    const index = this.readIndex(taskId)
    const entry = index.entries.find((e) => e.path === displayPath)
    if (!entry) return "unavailable"
    // Ревизия c8: путь снятия baseline авторитетнее пересчитанного на месте —
    // вызывающий контекст (UI отката) каталога проекта не знает.
    const abs = entry.absPath ?? absPath
    if (!entry.local || !abs) return "unavailable"
    if (entry.existedBefore && !entry.baselineRef) return "unavailable"

    if (entry.finalFingerprint) {
      const now = SnapshotStore.fingerprint(abs)
      const same =
        (now === null && !entry.existedBefore) ||
        (now !== null &&
          now.size === entry.finalFingerprint.size &&
          Math.abs(now.mtimeMs - entry.finalFingerprint.mtimeMs) < 1)
      if (!same && !entry.restored) return "skipped_changed_externally"
    }

    try {
      if (!entry.existedBefore) {
        // Файла до задачи не было — откат означает его удаление.
        try {
          fs.unlinkSync(abs)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          // Уже удалён — цель достигнута, это не ошибка (идемпотентность).
          if (code !== "ENOENT") throw err
        }
      } else {
        const bytes = fs.readFileSync(path.join(this.taskDir(taskId), entry.baselineRef as string))
        // Атомарно: tmp + rename, иначе прерывание на середине записи оставило бы
        // файл в полусостоянии — хуже, чем неоткаченная правка.
        const tmp = `${abs}.mcp-hub-rollback-${process.pid}`
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(tmp, bytes)
        fs.renameSync(tmp, abs)
      }
      entry.restored = true
      // После отката наш «последний известный» отпечаток — это baseline-состояние,
      // иначе повторный откат счёл бы файл изменённым снаружи.
      entry.finalFingerprint = SnapshotStore.fingerprint(abs) ?? undefined
      this.writeIndex(taskId, index)
      return "restored"
    } catch {
      return "error"
    }
  }

  /**
   * Построчный дифф `baseline ↔ текущее содержимое` для отчёта. Побочно ставит
   * отпечаток «файл в том виде, в каком мы его оставили» — на него потом
   * опирается safety-valve отката.
   *
   * null — снапшота нет либо его байты недоступны: отчёт в этом случае честно
   * скажет «откат недоступен» вместо показа пустого диффа.
   */
  diffAgainstBaseline(taskId: string, displayPath: string, absPath: string | null): LineDiff | null {
    const baseline = this.readBaselineText(taskId, displayPath)
    if (baseline === null) return null
    // Ревизия c8: дифф читает файл по пути снятия baseline (абсолютный путь
    // сохранён в индексе) — иначе относительный путь из чужого контекста
    // указывал не на тот файл.
    const entry = this.readIndex(taskId).entries.find((e) => e.path === displayPath)
    const abs = entry?.absPath ?? absPath
    let current = ""
    if (abs) {
      try {
        current = fs.readFileSync(abs, "utf8")
      } catch {
        // Файла нет — правка его удалила; пустая строка даёт корректный дифф удаления.
        current = ""
      }
    }
    this.stampFinal(taskId, displayPath, abs)
    return diffLines(baseline, current)
  }

  /** Откатывали ли уже этот файл. */
  isRestored(taskId: string, displayPath: string): boolean {
    return this.readIndex(taskId).entries.find((e) => e.path === displayPath)?.restored === true
  }

  /** Удаление всех снапшотов задачи — при вытеснении её из пула. */
  evict(taskId: string): void {
    try {
      fs.rmSync(this.taskDir(taskId), { recursive: true, force: true })
    } catch {
      // Каталога нет либо занят — не критично, место освободится позже.
    }
  }
}
