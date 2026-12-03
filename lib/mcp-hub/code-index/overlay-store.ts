/**
 * DirtyOverlayStore — RAM-слой свежести кодового индекса (ТЗ-АРХ-1 §3.15.3).
 *
 * Выделен из service.ts: каждая запись несёт монотонную ревизию `rev` и флаг
 * `committed`, удаление выполняется ТОЛЬКО при совпадении ревизий (ABA-защита:
 * быстрая последовательная правка → коммит → повторная правка того же файла
 * больше не вытесняет свежий граф), а вытеснение (TTL/потолок) не трогает
 * записи, чьи данные ещё не закреплены в SQLite (`committed === false`) —
 * раньше TTL мог выселить незакоммиченный граф, и чтения молча откатывались
 * к устаревшим строкам БД.
 *
 * Сервис остаётся координатором жизненного цикла; этот модуль не знает ни о
 * SQLite, ни о воркерах.
 */
import type { ParsedFileGraph } from "./types"

/** Живой граф переиндексированного файла (данные новее SQLite). */
export interface OverlayGraphEntry {
  readonly deleted: false
  readonly graph: ParsedFileGraph
  readonly at: number
  /** Монотонная ревизия записи (для ABA-защиты при удалении по коммиту). */
  readonly rev: number
  /** Данные закреплены в SQLite (запись можно безопасно вытеснять). */
  committed: boolean
}

/** Tombstone удалённого файла (мгновенно прячет файл из чтений). */
export interface OverlayTombstoneEntry {
  readonly deleted: true
  readonly at: number
  /** Уникальный токен экземпляра tombstone (ABA при удалении → пересоздании). */
  readonly token: symbol
  readonly rev: number
  committed: boolean
}

export type OverlayEntry = OverlayGraphEntry | OverlayTombstoneEntry

/** Результат записи в overlay (квитанция для последующего коммита). */
export interface OverlayReceipt {
  readonly rev: number
  /** Токен tombstone (только для удалённых файлов). */
  readonly token?: symbol
}

/**
 * Хранилище overlay: Map<absPath, entry> с монотонной ревизией, TTL и
 * потолком размера. Все операции синхронны (главный поток, микросекунды).
 */
export class DirtyOverlayStore {
  private entries = new Map<string, OverlayEntry>()
  /** ТЗ V39-04: пути, чей свежий граф сброшен бэкпрессером ДО коммита —
   *  DB-версия для них НЕ подтверждена. Чтения скрывают их DB-строки,
   *  покрытие индекса помечается stale до перечитывания файла. */
  private stale = new Set<string>()
  /** Потолок множества stale: сверх него — флаг «всё устарело». */
  private static readonly STALE_MAX = 10_000
  private staleOverflow = false
  private nextRev = 1
  readonly max: number
  readonly ttlMs: number
  /** ТЗ-АРХ-4-АУДИТ (P1-11): ЖЁСТКИЙ потолок незакоммиченных записей —
   * раньше evict() пропускал pending (max=32 не ограничивал: 33-я запись
   * жила в RAM бессрочно при медленном/упавшем коммите). */
  readonly maxPending: number
  /** Жёсткий потолок суммарного объёма pending (байты исходников, proxy). */
  readonly maxPendingBytes: number

  constructor(opts: { max: number; ttlMs: number; maxPending?: number; maxPendingBytes?: number }) {
    this.max = opts.max
    this.ttlMs = opts.ttlMs
    this.maxPending = opts.maxPending ?? opts.max
    this.maxPendingBytes = opts.maxPendingBytes ?? 64 * 1024 * 1024
  }

  /** Монотонная ревизия хранилища (инкремент на каждой мутации). */
  get revision(): number {
    return this.nextRev
  }

  get size(): number {
    return this.entries.size
  }

  /** Число незакоммиченных записей (pending). */
  get pendingCount(): number {
    let count = 0
    for (const entry of this.entries.values()) if (!entry.committed) count++
    return count
  }

  /** Суммарный объём pending (байты исходников — proxy памяти). */
  get pendingBytes(): number {
    let bytes = 0
    for (const entry of this.entries.values()) if (!entry.committed && !entry.deleted) bytes += entry.graph.sizeBytes
    return bytes
  }

  has(absPath: string): boolean {
    return this.entries.has(absPath)
  }

  get(absPath: string): OverlayEntry | undefined {
    return this.entries.get(absPath)
  }

  entriesIterable(): IterableIterator<[string, OverlayEntry]> {
    return this.entries.entries()
  }

  keysIterable(): IterableIterator<string> {
    return this.entries.keys()
  }

  /** ТЗ V39-04: DB-версия пути не подтверждена (свежий граф был сброшен). */
  isStale(absPath: string): boolean {
    return this.staleOverflow || this.stale.has(absPath)
  }

  get staleCount(): number {
    return this.staleOverflow ? Number.POSITIVE_INFINITY : this.stale.size
  }

  staleIterable(): IterableIterator<string> {
    return this.stale.values()
  }

  /** Путь перечитан и заново закоммичен (или подтверждён) — DB снова достоверна. */
  clearStale(absPath: string): void {
    this.stale.delete(absPath)
  }

  /** Полная переиндексация завершена — флаг переполнения снимается. */
  resetStale(): void {
    this.stale.clear()
    this.staleOverflow = false
  }

  /** Живой граф правки файла (данные свежее SQLite). Возвращает квитанцию. */
  setGraph(graph: ParsedFileGraph): OverlayReceipt {
    const rev = this.nextRev++
    this.entries.set(graph.absPath, { deleted: false, graph, at: Date.now(), rev, committed: false })
    return { rev }
  }

  /** Tombstone удалённого файла. Возвращает квитанцию с токеном. */
  setTombstone(absPath: string): OverlayReceipt {
    const rev = this.nextRev++
    const token = Symbol("overlay-tombstone")
    this.entries.set(absPath, { deleted: true, at: Date.now(), token, rev, committed: false })
    return { rev, token }
  }

  /**
   * Фиксация коммита (данные закреплены в SQLite). Запись удаляется ТОЛЬКО
   * если её ревизия совпала с ревизией коммита: `current.rev === committedRev`
   * (ABA-защита). Более свежая правка (rev > committedRev) продолжает служить
   * чтениям — её коммит ещё в полёте. Возвращает true, если запись удалена.
   */
  commitEntry(absPath: string, receipt: OverlayReceipt): boolean {
    const entry = this.entries.get(absPath)
    if (!entry || entry.rev !== receipt.rev) return false
    if (receipt.token !== undefined && (!("token" in entry) || entry.token !== receipt.token)) return false
    entry.committed = true
    this.entries.delete(absPath)
    // Коммит именно этой ревизии подтверждён — DB достоверна для пути.
    this.stale.delete(absPath)
    return true
  }

  /** Безусловное удаление (явная инвалидация / закрытие сервиса). */
  delete(absPath: string): void {
    this.entries.delete(absPath)
  }

  /**
   * Вытеснение: TTL просроченных и потолок размера. Записи с
   * `committed === false` НЕ вытесняются — их данных ещё нет в SQLite,
   * выселение откатило бы чтения к устаревшему состоянию. Каждая позиция
   * хранит максимум одну запись, поэтому рост ограничен числом путей,
   * редактируемых при незавершённых коммитах.
   */
  evict(): void {
    const now = Date.now()
    for (const [key, entry] of this.entries) {
      if (entry.committed && now - entry.at > this.ttlMs) this.entries.delete(key)
    }
    while (this.entries.size > this.max) {
      let oldestKey: string | null = null
      let oldestAt = Infinity
      for (const [key, entry] of this.entries) {
        if (!entry.committed) continue
        if (entry.at < oldestAt) {
          oldestAt = entry.at
          oldestKey = key
        }
      }
      if (oldestKey === null) break // вытеснять больше нечего — только незакоммиченные
      this.entries.delete(oldestKey)
    }
    // P1-11: бэкпрессер pending — ЖЁСТКИЕ потолки (count и bytes). Незакоммиченный
    // граф — единственные свежие данные пути, но память не может расти
    // бесконечно: старейший pending УДАЛЯЕТСЯ, путь помечается устаревшим —
    // точный запрос перечитает ФС (ensureFresh), источник истины не теряется.
    // Глобальные чтения до перекоммита видят DB последнего коммита (честно
    // ограниченное окно, а не неограниченный RAM).
    let droppedPending = 0
    while (this.pendingCount > this.maxPending || this.pendingBytes > this.maxPendingBytes) {
      let oldestKey: string | null = null
      let oldestAt = Infinity
      for (const [key, entry] of this.entries) {
        if (entry.committed) continue
        if (entry.at < oldestAt) {
          oldestAt = entry.at
          oldestKey = key
        }
      }
      if (oldestKey === null) break
      this.entries.delete(oldestKey)
      // ТЗ V39-04: НЕ молча возвращать старые строки — DB-версия пути
      // помечается неподтверждённой (чтения её скрывают, покрытие stale).
      if (this.stale.size < DirtyOverlayStore.STALE_MAX) this.stale.add(oldestKey)
      else this.staleOverflow = true
      droppedPending++
    }
    if (droppedPending > 0) this.pendingDropped = (this.pendingDropped ?? 0) + droppedPending
  }

  /** Сколько pending-записей сброшено бэкпрессером (диагностика/тесты). */
  pendingDropped?: number

  /** Полная очистка (закрытие сервиса, тесты). */
  clear(): void {
    this.entries.clear()
    this.stale.clear()
    this.staleOverflow = false
  }
}
