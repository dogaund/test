/**
 * Персистентная статистика success rate планировщика по классам задач
 * (§B.2.3, §F доводочного ТЗ).
 *
 * Класс задачи = отсортированный whitelist инструментов через запятую (тот же
 * ключ, что и в usage-stats.recordDelegate). Для каждой пары
 * providerId × classKey копим {done, failed}. Success rate = done/(done+failed);
 * при < MIN_OBSERVATIONS наблюдениях — нейтральные 0.5 (не наказываем новичков).
 *
 * Хранилище — JSON в каталоге кэша (.mcp-hub-cache/delegate-class-stats.json),
 * путь резолвится через getCacheDir(). Запись атомарна (tmp + rename) с
 * debounce 1с. Чтение — синхронно при первом обращении (кэш маленький).
 */

import fs from "node:fs"
import path from "node:path"
import { getCacheDir } from "../cache-dir"

const FILE_NAME = "delegate-class-stats.json"
/** Порог наблюдений, ниже которого success rate считается нейтральным. */
const MIN_OBSERVATIONS = 3
/** Нейтральный success rate для «новичков» (мало наблюдений). */
const NEUTRAL_SUCCESS_RATE = 0.5
const DEBOUNCE_MS = 1_000

interface ClassCounters {
  done: number
  failed: number
}

function file(): string {
  return path.join(getCacheDir(), FILE_NAME)
}

export class ClassStatsStore {
  /** providerId → (classKey → counters). */
  private stats = new Map<string, Map<string, ClassCounters>>()
  private loaded = false
  private writeTimer: NodeJS.Timeout | null = null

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
      const parsed = JSON.parse(raw) as Record<string, Record<string, ClassCounters>>
      for (const [providerId, classes] of Object.entries(parsed ?? {})) {
        const inner = new Map<string, ClassCounters>()
        for (const [classKey, c] of Object.entries(classes ?? {})) {
          if (c && typeof c.done === "number" && typeof c.failed === "number") {
            inner.set(classKey, { done: c.done, failed: c.failed })
          }
        }
        this.stats.set(providerId, inner)
      }
    } catch {
      // битый JSON — начинаем с пустого
    }
  }

  /** Регистрирует исход задачи для пары провайдер × класс. */
  record(providerId: string, classKey: string, outcome: "done" | "failed"): void {
    this.ensureLoaded()
    let inner = this.stats.get(providerId)
    if (!inner) {
      inner = new Map()
      this.stats.set(providerId, inner)
    }
    let c = inner.get(classKey)
    if (!c) {
      c = { done: 0, failed: 0 }
      inner.set(classKey, c)
    }
    c[outcome]++
    this.scheduleWrite()
  }

  /**
   * Success rate пары провайдер × класс. При < MIN_OBSERVATIONS наблюдениях —
   * NEUTRAL_SUCCESS_RATE (нейтрально, чтобы не топить непроверенных).
   */
  successRate(providerId: string, classKey: string): number {
    this.ensureLoaded()
    const c = this.stats.get(providerId)?.get(classKey)
    if (!c) return NEUTRAL_SUCCESS_RATE
    const total = c.done + c.failed
    if (total < MIN_OBSERVATIONS) return NEUTRAL_SUCCESS_RATE
    return c.done / total
  }

  /** Снимок счётчиков пары (для UI/тестов). */
  get(providerId: string, classKey: string): ClassCounters {
    this.ensureLoaded()
    const c = this.stats.get(providerId)?.get(classKey)
    return c ? { ...c } : { done: 0, failed: 0 }
  }

  private scheduleWrite(): void {
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      this.flush()
    }, DEBOUNCE_MS)
    this.writeTimer.unref?.()
  }

  /** Синхронно и атомарно сбрасывает статистику на диск. */
  flush(): void {
    // Подхватываем существующий файл до записи: иначе пустой (ни разу не
    // загруженный) стор затрёт уже накопленную на диске историю при
    // dispose/restart (регресс §B.2.3).
    this.ensureLoaded()
    const out: Record<string, Record<string, ClassCounters>> = {}
    for (const [providerId, inner] of this.stats) {
      out[providerId] = {}
      for (const [classKey, c] of inner) out[providerId][classKey] = { ...c }
    }
    try {
      const target = file()
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const tmp = `${target}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(out, null, 2), "utf8")
      fs.renameSync(tmp, target)
    } catch {
      // не критично — статистика восстановится из рантайма
    }
  }
}
