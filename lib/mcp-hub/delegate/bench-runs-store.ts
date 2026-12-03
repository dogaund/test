/**
 * Переносимое хранилище прогонов бенча (TZ-badges-persistence §3.4).
 *
 * ЗАЧЕМ. Прогон бенча — это часы работы: сита, задачи, отложенные по квоте пары.
 * Раньше он жил только в `.mcp-hub-cache/delegate-state.db` (в .gitignore),
 * поэтому перенос проекта заставлял начинать замер с нуля. Здесь прогоны лежат
 * в трекаемом `.mcp-hub/bench-runs.json`, и незавершённый прогон можно
 * ДОСЧИТАТЬ, а не перезапускать.
 *
 * ОТДЕЛЬНЫЙ ФАЙЛ от badges.json — сознательно. Вердикт меняется единицы раз за
 * прогон, а прогресс — после каждой пары и каждого сита. В одном файле частая
 * запись прогресса шумела бы в истории вечных вердиктов и повышала риск потерять
 * их при обрыве записи. Разные жизненные циклы — разные файлы.
 *
 * ФОРМАТ. Отражает BenchRunRow из persistence.ts, но progress и pairs хранятся
 * СТРУКТУРАМИ, а не строками: файл и так JSON, двойное экранирование сделало бы
 * его нечитаемым и не диффящимся. На границе со БД конвертируем обратно в строки.
 *
 * РЕТЕНШН (§3.4). Тащить в проект всю историю незачем: храним все running и
 * paused (их можно досчитать) плюс последние 3 терминальных (done/cancelled)
 * для истории. Остальное отбрасывается при записи.
 *
 * Запись атомарная (tmp + rename) с debounce 1 с — как в ClassStatsStore.
 */

import fs from "node:fs"
import path from "node:path"
import { getHubHome } from "../cache-dir"
import type { BenchRunRow } from "./persistence"

const FILE_NAME = "bench-runs.json"
const SCHEMA_VERSION = 1
const DEBOUNCE_MS = 1_000
/** Сколько терминальных прогонов (done/cancelled) держать в проекте. */
const TERMINAL_KEEP = 3
/** Незавершённые статусы: сохраняются все — их можно продолжить. */
const LIVE_STATUSES = new Set(["running", "paused"])

function file(): string {
  return path.join(getHubHome(), FILE_NAME)
}

/** Разбирает JSON-строку из БД в структуру для файла. Мусор → null. */
function toStructure(raw: string | null | undefined): unknown {
  if (!raw) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

/** Обратно в строку для БД/рантайма. null → пустая структура. */
function toJsonString(v: unknown, fallback: string): string {
  if (v == null) return fallback
  if (typeof v === "string") return v // легаси-файл со строкой внутри
  try {
    return JSON.stringify(v)
  } catch {
    return fallback
  }
}

export class BenchRunsStore {
  private runs = new Map<string, BenchRunRow>()
  private loaded = false
  private writeTimer: NodeJS.Timeout | null = null

  /** Синхронно поднимает файл при первом обращении. Битый JSON → пусто. */
  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    let raw: string
    try {
      raw = fs.readFileSync(file(), "utf8")
    } catch {
      return
    }
    try {
      const parsed = JSON.parse(raw) as { runs?: unknown } | null
      const list = Array.isArray(parsed?.runs) ? parsed!.runs : []
      for (const item of list) {
        const row = this.sanitize(item)
        if (row) this.runs.set(row.runId, row)
      }
    } catch {
      // Битый файл не роняет хаб: прогоны поднимутся из БД.
    }
  }

  /** Проверяет запись файла и приводит к форме BenchRunRow. Мусор → null. */
  private sanitize(item: unknown): BenchRunRow | null {
    if (!item || typeof item !== "object") return null
    const o = item as Record<string, unknown>
    const runId = typeof o.runId === "string" ? o.runId.trim() : ""
    const status = typeof o.status === "string" ? o.status.trim() : ""
    if (!runId || !status) return null
    const num = (x: unknown): number => {
      const n = Number(x)
      return Number.isFinite(n) && n > 0 ? n : 0
    }
    return {
      runId,
      status,
      startedAt: num(o.startedAt),
      pausedAt: num(o.pausedAt),
      finishedAt: num(o.finishedAt),
      progress: toJsonString(o.progress, "{}"),
      pairs: toJsonString(o.pairs, "[]"),
      updatedAt: num(o.updatedAt),
    }
  }

  /** Все прогоны из файла (форма БД) — для слияния при старте. */
  list(): BenchRunRow[] {
    this.ensureLoaded()
    return [...this.runs.values()].map((r) => ({ ...r }))
  }

  /** Зеркалирует прогон в файл (вызывается на том же пути, что запись в БД). */
  save(row: BenchRunRow): void {
    this.ensureLoaded()
    this.runs.set(row.runId, { ...row })
    this.applyRetention()
    this.scheduleWrite()
  }

  /** Убирает прогон (чистка отменённых — вслед за deleteBenchRun). */
  delete(runId: string): void {
    this.ensureLoaded()
    if (this.runs.delete(runId)) this.scheduleWrite()
  }

  /** Оставляет все живые прогоны и TERMINAL_KEEP свежих терминальных. */
  private applyRetention(): void {
    const terminal = [...this.runs.values()]
      .filter((r) => !LIVE_STATUSES.has(r.status))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    for (const stale of terminal.slice(TERMINAL_KEEP)) this.runs.delete(stale.runId)
  }

  private scheduleWrite(): void {
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      this.flush()
    }, DEBOUNCE_MS)
    this.writeTimer.unref?.()
  }

  /** Синхронно и атомарно сбрасывает прогоны на диск. */
  flush(): void {
    this.ensureLoaded()
    this.applyRetention()
    // Свежие первыми — как в loadBenchRuns, чтобы файл читался в том же порядке.
    const runs = [...this.runs.values()]
      .sort((a, b) => b.startedAt - a.startedAt || a.runId.localeCompare(b.runId))
      .map((r) => ({
        runId: r.runId,
        status: r.status,
        startedAt: r.startedAt,
        pausedAt: r.pausedAt,
        finishedAt: r.finishedAt,
        progress: toStructure(r.progress),
        pairs: toStructure(r.pairs),
        updatedAt: r.updatedAt,
      }))
    const out = { schemaVersion: SCHEMA_VERSION, updatedAt: Date.now(), runs }
    try {
      const target = file()
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const tmp = `${target}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`, "utf8")
      fs.renameSync(tmp, target)
    } catch {
      // Не критично: прогоны остаются в БД.
    }
  }
}

/**
 * Слияние прогонов БД и файла по updatedAt (§4): новее выигрывает, при равенстве
 * — файл (как явно перенесённый пользователем). Оба направления реальны: файл
 * новее при свежем развёртывании (БД пуста), БД новее — когда бенч успел
 * записать прогресс, а debounce-запись файла не дошла.
 */
export function mergeBenchRuns(dbRows: BenchRunRow[], fileRows: BenchRunRow[]): BenchRunRow[] {
  const merged = new Map<string, BenchRunRow>()
  for (const r of dbRows) merged.set(r.runId, r)
  for (const r of fileRows) {
    const existing = merged.get(r.runId)
    if (!existing || r.updatedAt >= existing.updatedAt) merged.set(r.runId, r)
  }
  return [...merged.values()].sort((a, b) => b.startedAt - a.startedAt)
}
