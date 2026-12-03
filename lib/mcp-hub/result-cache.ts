/**
 * Дедупликация и diff-режим для «наблюдательных» инструментов + TTL-кэш
 * для идемпотентных.
 *
 * 1. Дедуп: если снапшот/консоль/сеть вернули РОВНО тот же текст, что и в
 *    прошлый раз (hash совпал), агент получает короткое «Без изменений»
 *    вместо повторных тысяч символов.
 * 2. Diff: если текст изменился, но большая часть строк совпадает, хаб
 *    отдаёт только добавленные/удалённые строки. Для a11y-снапшотов uid
 *    вида "3_17" нормализуется при сравнении (номер снапшота растёт при
 *    каждом вызове), но в выдаче остаются НОВЫЕ uid — по ним можно кликать.
 * 3. TTL-кэш: идемпотентные вызовы (git log/show, документация) с теми же
 *    аргументами в течение TTL отвечают из кэша без похода в дочерний процесс.
 */

import { createHash } from "node:crypto"
import { loadCacheFile, saveCacheDebounced } from "./cache-store"
import { BoundedCache, jsonBytes } from "./bounded-cache"

/** Имена файлов персистентного кэша (в ~/.mcp-hub/cache/). */
const DEDUP_CACHE_FILE = "observation-dedup.json"
const TTL_CACHE_FILE = "ttl-cache.json"

/** Diff отдаётся только когда он ощутимо меньше полного текста. */
const DIFF_MAX_RATIO = 0.6
/** Ниже этого размера дедуп/diff не окупаются — проще отдать как есть. */
const MIN_TEXT_FOR_DEDUP = 600

/** uid в снапшотах chrome-devtools: "<snapshotId>_<nodeId>". Номер снапшота растёт каждый вызов. */
const UID_RE = /\b(\d+)_(\d+)\b/g

/** Нормализует строку для сравнения: маскирует номер снапшота в uid. */
function normalizeLine(line: string): string {
  return line.replace(UID_RE, "#_$2")
}

function hashText(text: string): string {
  return createHash("sha1").update(text).digest("hex")
}

export type DedupAction = "full" | "unchanged" | "diff"

export interface DedupOutcome {
  action: DedupAction
  text: string
}

interface Baseline {
  hash: string
  lines: string[]
  normalized: string[]
  at: number
}

/** Follow-up вызовы того же инструмента считаем «той же сессией наблюдения» в течение 10 минут. */
const BASELINE_TTL_MS = 10 * 60 * 1000

export class ObservationDedup {
  private baselines = new BoundedCache<string, Baseline>(40, 8 * 1024 ** 2,
    (base, key) => (key.length + base.lines.reduce((sum, line) => sum + line.length, 0) + base.normalized.reduce((sum, line) => sum + line.length, 0)) * 2)

  constructor() {
    // Восстанавливаем базовые снимки прошлой сессии, отбрасывая протухшие по TTL.
    const saved = loadCacheFile<Array<[string, Baseline]>>(DEDUP_CACHE_FILE)
    if (Array.isArray(saved)) {
      const now = Date.now()
      for (const entry of saved) {
        if (!Array.isArray(entry) || entry.length !== 2) continue
        const [key, base] = entry
        if (base && typeof base.at === "number" && now - base.at <= BASELINE_TTL_MS) {
          this.baselines.set(key, base)
        }
      }
    }
  }

  /**
   * Сравнивает новый результат с прошлым вызовом того же инструмента (с теми же
   * аргументами) и возвращает либо полный текст, либо «без изменений», либо diff.
   */
  process(server: string, tool: string, argsKey: string, text: string): DedupOutcome {
    const key = `${server}__${tool}::${argsKey}`
    const now = Date.now()
    const hash = hashText(normalizeText(text))
    const prev = this.baselines.get(key)

    const lines = text.split("\n")
    const normalized = lines.map(normalizeLine)
    this.baselines.set(key, { hash, lines, normalized, at: now })
    this.evict()
    this.persist()

    if (!prev || now - prev.at > BASELINE_TTL_MS || text.length < MIN_TEXT_FOR_DEDUP) {
      return { action: "full", text }
    }

    if (prev.hash === hash) {
      return {
        action: "unchanged",
        text: `[Без изменений с прошлого вызова ${tool}: результат идентичен (hash совпал), ${text.length.toLocaleString("ru-RU")} символов скрыто хабом. Если нужен полный текст — измените аргументы вызова.]`,
      }
    }

    // Позиционный unified-diff (hunks с контекстом) — порядок и позиции строк
    // сохраняются, соседние правки группируются. При слишком большом
    // расхождении (Myers превысил лимит правок) деградируем до старого
    // мультимножественного diff (без позиций, но дёшево).
    const unified = buildUnifiedDiff(prev.normalized, prev.lines, normalized, lines)
    const diff = unified ?? buildLineDiff(prev.normalized, prev.lines, normalized, lines)
    if (diff && diff.length <= text.length * DIFF_MAX_RATIO) {
      const legend = unified
        ? `строки с "+" добавлены, с "-" удалены, "@@ -старая,длина +новая,длина @@" — позиции блоков (1-based), строки без префикса — контекст; uid актуальны`
        : `строки с "+" добавлены, с "-" удалены (без позиций); uid актуальны`
      return {
        action: "diff",
        text:
          `[Diff с прошлого вызова ${tool} (полный результат ${text.length.toLocaleString("ru-RU")} симв. скрыт хабом; ${legend}):]\n` +
          diff,
      }
    }
    return { action: "full", text }
  }

  /** Сбрасывает базовые снимки (например, при переподключении сервера). */
  invalidateServer(server: string) {
    const prefix = `${server}__`
    let changed = false
    for (const key of this.baselines.keys()) {
      if (key.startsWith(prefix)) {
        this.baselines.delete(key)
        changed = true
      }
    }
    if (changed) this.persist()
  }

  private evict() {
    // Не даём карте расти бесконечно: храним максимум 40 базовых снимков.
    while (this.baselines.size > 40) {
      const oldest = this.baselines.keys().next().value
      if (oldest === undefined) break
      this.baselines.delete(oldest)
    }
  }

  /** Отложенно сериализует базовые снимки на диск (переживают рестарт хаба). */
  private persist() {
    saveCacheDebounced(DEDUP_CACHE_FILE, () => [...this.baselines.entries()])
  }
}

function normalizeText(text: string): string {
  return text.replace(UID_RE, "#_$2")
}

// --- Позиционный unified-diff -----------------------------------------------
//
// Мультимножественный diff (fallback ниже) теряет порядок и позиции: все «+»
// идут одним блоком, все «-» другим, и модель не видит, ГДЕ в снапшоте
// произошла правка. Unified-diff группирует соседние правки в hunks с
// заголовком "@@ -a,b +c,d @@" и контекстными строками вокруг — модель получает
// якоря для навигации, а замена строки видна как соседние «-»/«+».
//
// Алгоритм — Myers O((N+M)·D) с ограничением D: если правок больше лимита,
// diff всё равно не окупится (сработает DIFF_MAX_RATIO), поэтому не жжём CPU
// и деградируем до дешёвого мультимножественного диффа.

/** Контекстных строк вокруг каждого hunk'а. */
const DIFF_CONTEXT_LINES = 2
/** Максимум правок (D) для Myers: больше — diff не окупается, fallback. */
const MYERS_MAX_D = 500

type DiffOp = { op: "=" | "+" | "-"; text: string }

/**
 * Myers shortest-edit-script по нормализованным строкам. Возвращает
 * последовательность операций ("=" — контекст из НОВОГО текста, "+" — новая
 * строка, "-" — удалённая из старого) или null, если правок больше maxD.
 */
function myersOps(aNorm: string[], aRaw: string[], bNorm: string[], bRaw: string[], maxD: number): DiffOp[] | null {
  const n = aNorm.length
  const m = bNorm.length
  const max = Math.min(n + m, maxD)
  const offset = max
  const v = new Array<number>(2 * max + 1).fill(0)
  const trace: number[][] = []

  let foundD = -1
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]
      } else {
        x = v[offset + k - 1] + 1
      }
      let y = x - k
      while (x < n && y < m && aNorm[x] === bNorm[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        foundD = d
        break outer
      }
    }
  }
  if (foundD < 0) return null

  // Backtrack: восстанавливаем путь от (n, m) к (0, 0) по снимкам v.
  const ops: DiffOp[] = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d--) {
    const vPrev = trace[d]
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && vPrev[offset + k - 1] < vPrev[offset + k + 1])) {
      prevK = k + 1 // спуск: вставка строки из b
    } else {
      prevK = k - 1 // сдвиг вправо: удаление строки из a
    }
    const prevX = vPrev[offset + prevK]
    const prevY = prevX - prevK
    // Диагональ (совпадения) после правки.
    while (x > prevX && y > prevY) {
      x--
      y--
      ops.push({ op: "=", text: bRaw[y] })
    }
    if (prevK === k + 1) {
      y--
      ops.push({ op: "+", text: bRaw[y] })
    } else {
      x--
      ops.push({ op: "-", text: aRaw[x] })
    }
    x = prevX
    y = prevY
  }
  // Начальная диагональ до первой правки.
  while (x > 0 && y > 0) {
    x--
    y--
    ops.push({ op: "=", text: bRaw[y] })
  }
  ops.reverse()
  return ops
}

/**
 * Строит unified-diff с hunk-заголовками и DIFF_CONTEXT_LINES контекста.
 * Для сравнения используются нормализованные строки (uid-номера снапшота
 * замаскированы), в выдачу идут сырые: контекст и «+» — из нового текста
 * (свежие uid, по ним можно кликать), «-» — из старого.
 * null — если правок больше лимита Myers (diff не окупится) или их нет вовсе.
 */
function buildUnifiedDiff(prevNorm: string[], prevRaw: string[], nextNorm: string[], nextRaw: string[]): string | null {
  // Общие префикс/суффикс срезаем заранее: типичный случай (дописанные в конец
  // строки лога) превращается в крошечную задачу для Myers.
  let start = 0
  const maxStart = Math.min(prevNorm.length, nextNorm.length)
  while (start < maxStart && prevNorm[start] === nextNorm[start]) start++
  let endA = prevNorm.length
  let endB = nextNorm.length
  while (endA > start && endB > start && prevNorm[endA - 1] === nextNorm[endB - 1]) {
    endA--
    endB--
  }

  const ops = myersOps(
    prevNorm.slice(start, endA),
    prevRaw.slice(start, endA),
    nextNorm.slice(start, endB),
    nextRaw.slice(start, endB),
    MYERS_MAX_D,
  )
  if (!ops) return null
  if (!ops.some((o) => o.op !== "=")) return null

  // Полный список операций с учётом срезанных префикса/суффикса (для контекста
  // на границах hunk'ов). Префикс/суффикс — контекст из нового текста.
  const full: DiffOp[] = [
    ...nextRaw.slice(0, start).map((text): DiffOp => ({ op: "=", text })),
    ...ops,
    ...nextRaw.slice(endB).map((text): DiffOp => ({ op: "=", text })),
  ]

  // Группировка в hunks: правки, между которыми ≤ 2×контекст совпадающих
  // строк, попадают в один hunk. Позиции считаем в обеих системах координат.
  const lines: string[] = []
  let aLine = 1 // 1-based позиция в старом тексте
  let bLine = 1 // 1-based позиция в новом тексте
  let i = 0
  while (i < full.length) {
    if (full[i].op === "=") {
      aLine++
      bLine++
      i++
      continue
    }
    // Начало hunk'а: захватываем контекст перед первой правкой.
    const ctxBefore = Math.min(DIFF_CONTEXT_LINES, i)
    let hunkStart = i - ctxBefore
    // Убеждаемся, что захваченный контекст действительно контекст (op "=").
    while (hunkStart < i && full[hunkStart].op !== "=") hunkStart++
    const hunkALine = aLine - (i - hunkStart)
    const hunkBLine = bLine - (i - hunkStart)

    // Расширяем hunk, пока правки идут ближе, чем 2×контекст + 1 совпадений.
    let j = i
    let lastChange = i
    while (j < full.length) {
      if (full[j].op !== "=") {
        lastChange = j
        j++
        continue
      }
      // Считаем длину серии совпадений.
      let run = 0
      while (j + run < full.length && full[j + run].op === "=") run++
      if (j + run >= full.length || run > DIFF_CONTEXT_LINES * 2) break
      j += run
    }
    const hunkEnd = Math.min(full.length, lastChange + 1 + DIFF_CONTEXT_LINES)

    // Подсчёт длин hunk'а в координатах старого/нового текста.
    let aLen = 0
    let bLen = 0
    for (let k = hunkStart; k < hunkEnd; k++) {
      if (full[k].op !== "+") aLen++
      if (full[k].op !== "-") bLen++
    }
    lines.push(`@@ -${hunkALine},${aLen} +${hunkBLine},${bLen} @@`)
    for (let k = hunkStart; k < hunkEnd; k++) {
      const { op, text } = full[k]
      lines.push(op === "=" ? `  ${text}` : `${op} ${text}`)
    }

    // Продвигаем счётчики позиций до конца hunk'а.
    for (let k = i; k < hunkEnd; k++) {
      if (full[k].op !== "+") aLine++
      if (full[k].op !== "-") bLine++
    }
    i = hunkEnd
  }

  return lines.length > 0 ? lines.join("\n") : null
}

/**
 * Fallback: простой line-diff на мультимножествах — строки, которых не было
 * раньше, — «+»; строки, которые исчезли, — «-». Без позиций, но O(n): для
 * случаев, когда правок слишком много для Myers (unified не окупился бы).
 */
function buildLineDiff(
  prevNorm: string[],
  _prevRaw: string[],
  nextNorm: string[],
  nextRaw: string[],
): string | null {
  const prevCount = new Map<string, number>()
  for (const line of prevNorm) prevCount.set(line, (prevCount.get(line) ?? 0) + 1)

  const added: string[] = []
  for (let i = 0; i < nextNorm.length; i++) {
    const n = prevCount.get(nextNorm[i]) ?? 0
    if (n > 0) {
      prevCount.set(nextNorm[i], n - 1)
    } else {
      added.push(`+ ${nextRaw[i]}`)
    }
  }

  const removed: string[] = []
  for (const [line, count] of prevCount) {
    for (let k = 0; k < count; k++) removed.push(`- ${line}`)
  }

  if (added.length === 0 && removed.length === 0) return null
  const parts: string[] = []
  if (added.length > 0) parts.push(added.join("\n"))
  if (removed.length > 0) parts.push(removed.join("\n"))
  return parts.join("\n")
}

// ---------------------------------------------------------------------------
// TTL-кэш идемпотентных инструментов
// ---------------------------------------------------------------------------

/** TTL (мс) по инструментам, где повторный вызов с теми же аргументами почти наверняка вернёт то же. */
const TTL_BY_TOOL: Record<string, number> = {
  git__git_log: 30_000,
  git__git_show: 300_000,
  "context7__resolve-library-id": 600_000,
  "context7__get-library-docs": 600_000,
}

/** ТЗ-5 (c13, хвост manager.ts из аудита c12): инструменты, чьи результаты
 *  ход агента НЕ может изменить собственными действиями (внешняя документация) —
 *  только они кэшируются для agentRaw-вызовов. git-история/диффы агент меняет
 *  командами (commit/checkout), поэтому для него остаются мимо кэша. */
export const AGENT_TTL_SAFE_TOOLS = new Set(["context7__resolve-library-id", "context7__get-library-docs"])

interface CacheEntry {
  result: unknown
  expiresAt: number
}

export function getToolTtl(server: string, tool: string): number | null {
  return TTL_BY_TOOL[`${server}__${tool}`] ?? null
}

/** Стабильная сериализация аргументов для ключей кэша/дедупа. */
export function stableArgsKey(args: Record<string, unknown> | undefined): string {
  if (!args) return "{}"
  const sorted = Object.keys(args)
    .sort()
    .reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = args[k]
      return acc
    }, {})
  try {
    return JSON.stringify(sorted)
  } catch {
    return String(Date.now()) // несериализуемые аргументы — не кэшируем
  }
}

export class TtlCache {
  private entries = new BoundedCache<string, CacheEntry>(50, 8 * 1024 ** 2, (value, key) => jsonBytes(value) + key.length * 2)

  constructor() {
    // Восстанавливаем ещё не протухшие записи прошлой сессии хаба.
    const saved = loadCacheFile<Array<[string, CacheEntry]>>(TTL_CACHE_FILE)
    if (Array.isArray(saved)) {
      const now = Date.now()
      for (const entry of saved) {
        if (!Array.isArray(entry) || entry.length !== 2) continue
        const [key, value] = entry
        if (value && typeof value.expiresAt === "number" && value.expiresAt > now) {
          this.entries.set(key, value)
        }
      }
    }
  }

  get(key: string): unknown | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    return entry.result
  }

  set(key: string, result: unknown, ttlMs: number) {
    this.entries.set(key, { result, expiresAt: Date.now() + ttlMs })
    while (this.entries.size > 50) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    this.persist()
  }

  clear() {
    this.entries.clear()
    this.persist()
  }

  /** Отложенно сериализует TTL-записи на диск (переживают рестарт хаба). */
  private persist() {
    saveCacheDebounced(TTL_CACHE_FILE, () => [...this.entries.entries()])
  }
}
