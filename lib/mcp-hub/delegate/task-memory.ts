/**
 * Замер расхода ОЗУ задачами делегирования и оценка «сколько попросит следующая»
 * — вход для гейта, который не даёт принять задачу без запаса памяти.
 *
 * ГЛАВНОЕ ОГРАНИЧЕНИЕ, ОПРЕДЕЛИВШЕЕ ВЕСЬ ДИЗАЙН.
 *
 * Задачи делегирования выполняются В ОДНОМ процессе Node — своего процесса у
 * задачи нет, значит нет и своего RSS. Наблюдать можно только ОБЩИЙ
 * `process.memoryUsage().rss`, поэтому приписать прирост RSS конкретной задаче
 * честно лишь в один момент: когда она была ЕДИНСТВЕННОЙ активной. Если рядом
 * работали соседи, прирост — их общий, и разложить его по задачам нечем.
 *
 * Отсюда правило: сэмплируем всегда (пик нужен для показа), но в статистику
 * класса пишем ТОЛЬКО solo-замеры. Иначе оценка класса росла бы от числа
 * параллельных задач, гейт начал бы отказывать на пустом месте, и защита от OOM
 * превратилась бы в генератор ложных отказов.
 *
 * Класс задачи = отсортированный whitelist инструментов (тот же ключ, что в
 * usage-stats.recordDelegate и ClassStatsStore): задачи с одним набором
 * инструментов расходуют память похоже, а вот «прочитать файл» и «прогнать
 * браузер» — нет.
 *
 * Хранилище — JSON в каталоге кэша (.mcp-hub-cache/delegate-task-memory.json),
 * атомарная запись (tmp + rename) с debounce 1 с, как в ClassStatsStore. Кэш
 * НАМЕРЕННО не переносится вместе с проектом: RSS зависит от машины, версии
 * Node и разрядности, поэтому чужие замеры на новом хосте только врали бы.
 */

import fs from "node:fs"
import path from "node:path"
import { getCacheDir } from "../cache-dir"
import { processRssMb } from "../system-memory"

const FILE_NAME = "delegate-task-memory.json"
/** Интервал сэмплирования пика RSS. Реже — теряем пик, чаще — жжём CPU в простое. */
const SAMPLE_INTERVAL_MS = 2_000
/** Ниже этого числа solo-замеров оценка класса недостоверна — берём дефолт из настроек. */
const MIN_MEMORY_OBSERVATIONS = 3
/** Сколько последних solo-замеров храним на класс (скользящее окно под p95). */
const MAX_SAMPLES_PER_CLASS = 20
const DEBOUNCE_MS = 1_000

function file(): string {
  return path.join(getCacheDir(), FILE_NAME)
}

interface ActiveTask {
  classKey: string
  startRssMb: number
  peakRssMb: number
  /** Максимум одновременно активных задач за время жизни этой. 1 = замер solo и годен. */
  maxActive: number
}

export interface TaskMemoryEstimate {
  /** Оценка расхода класса, МБ. */
  estimateMb: number
  /** Сколько solo-замеров легло в основу. 0 = оценка взята из дефолта настроек. */
  samples: number
  /** true — оценка получена из замеров, а не из дефолта. */
  measured: boolean
}

/**
 * p95 по выборке (ближайший ранг). Именно p95, а не среднее: гейт защищает от
 * OOM, а туда приводит ХВОСТ распределения, который среднее как раз и скрывает.
 */
function p95(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return sorted[Math.max(0, idx)]
}

export class TaskMemoryTracker {
  /** classKey → последние solo-замеры прироста RSS (МБ). */
  private samples = new Map<string, number[]>()
  private active = new Map<string, ActiveTask>()
  private loaded = false
  private sampleTimer: NodeJS.Timeout | null = null
  private writeTimer: NodeJS.Timeout | null = null
  /** Пик RSS процесса за время, когда хоть одна задача была активна (для UI). */
  private lastPeakRssMb = 0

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
      const parsed = JSON.parse(raw) as Record<string, number[]>
      for (const [classKey, arr] of Object.entries(parsed ?? {})) {
        if (!Array.isArray(arr)) continue
        const clean = arr.filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)
        if (clean.length > 0) this.samples.set(classKey, clean.slice(-MAX_SAMPLES_PER_CLASS))
      }
    } catch {
      // битый JSON — начинаем с пустого, замеры наберутся заново
    }
  }

  /**
   * Задача пошла в работу. Фиксируем стартовый RSS и поднимаем счётчик активных:
   * с этого момента ни одна из активных задач уже не считается solo.
   */
  onTaskStart(taskId: string, classKey: string): void {
    this.ensureLoaded()
    if (this.active.has(taskId)) return
    const rss = processRssMb()
    this.active.set(taskId, { classKey, startRssMb: rss, peakRssMb: rss, maxActive: this.active.size + 1 })
    // Уже активные задачи тоже перестают быть одиночками.
    const n = this.active.size
    for (const t of this.active.values()) if (n > t.maxActive) t.maxActive = n
    this.startSampling()
  }

  /**
   * Задача завершилась. Прирост RSS идёт в статистику класса ТОЛЬКО если задача
   * всё время была единственной активной, иначе замер содержит рост соседей.
   */
  onTaskFinish(taskId: string): void {
    const t = this.active.get(taskId)
    if (!t) return
    this.active.delete(taskId)
    this.sample()
    if (this.active.size === 0) this.stopSampling()
    if (t.maxActive !== 1) return
    const delta = Math.max(0, t.peakRssMb - t.startRssMb)
    const arr = this.samples.get(t.classKey) ?? []
    arr.push(delta)
    while (arr.length > MAX_SAMPLES_PER_CLASS) arr.shift()
    this.samples.set(t.classKey, arr)
    this.scheduleWrite()
  }

  /**
   * Оценка расхода для класса: p95 solo-замеров, либо `fallbackMb` из настроек,
   * пока замеров меньше MIN_MEMORY_OBSERVATIONS. Возвращаем и число замеров —
   * гейту нужно объяснить заказчику, откуда взялась цифра в отказе.
   */
  estimate(classKey: string, fallbackMb: number): TaskMemoryEstimate {
    this.ensureLoaded()
    const arr = this.samples.get(classKey) ?? []
    if (arr.length < MIN_MEMORY_OBSERVATIONS) {
      return { estimateMb: fallbackMb, samples: arr.length, measured: false }
    }
    // Замеренный ноль (задача уложилась в уже выделенную кучу) — правдоподобен,
    // но опираться на него нельзя: следующая задача того же класса может
    // аллоцировать заново. Поэтому дефолт остаётся нижней границей.
    return { estimateMb: Math.max(p95(arr), 1), samples: arr.length, measured: true }
  }

  /** Активных задач сейчас (гейт учитывает их при расчёте запаса). */
  activeCount(): number {
    return this.active.size
  }

  /** Пик RSS процесса под нагрузкой, МБ (для показа в UI). */
  peakRssMb(): number {
    return this.lastPeakRssMb
  }

  /** Снимок замеров по классам — для UI и тестов. */
  snapshot(): Array<{ classKey: string; samples: number; p95Mb: number }> {
    this.ensureLoaded()
    return [...this.samples.entries()]
      .map(([classKey, arr]) => ({ classKey, samples: arr.length, p95Mb: p95(arr) }))
      .sort((a, b) => b.p95Mb - a.p95Mb)
  }

  private startSampling(): void {
    if (this.sampleTimer) return
    this.sampleTimer = setInterval(() => this.sample(), SAMPLE_INTERVAL_MS)
    // unref: таймер диагностики не имеет права держать процесс живым.
    this.sampleTimer.unref?.()
  }

  private stopSampling(): void {
    if (!this.sampleTimer) return
    clearInterval(this.sampleTimer)
    this.sampleTimer = null
  }

  /** Обновляет пик RSS у всех активных задач. Без активных — работы нет. */
  private sample(): void {
    if (this.active.size === 0) return
    const rss = processRssMb()
    if (rss > this.lastPeakRssMb) this.lastPeakRssMb = rss
    for (const t of this.active.values()) if (rss > t.peakRssMb) t.peakRssMb = rss
  }

  private scheduleWrite(): void {
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      this.flush()
    }, DEBOUNCE_MS)
    this.writeTimer.unref?.()
  }

  /** Синхронно и атомарно сбрасывает замеры на диск. */
  flush(): void {
    // Подхватываем файл до записи: пустой (ни разу не загруженный) трекер иначе
    // затёр бы накопленную историю при dispose/HMR — ровно тот регресс, что уже
    // ловили в ClassStatsStore.
    this.ensureLoaded()
    const out: Record<string, number[]> = {}
    for (const [classKey, arr] of this.samples) out[classKey] = [...arr]
    try {
      const target = file()
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const tmp = `${target}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(out, null, 2), "utf8")
      fs.renameSync(tmp, target)
    } catch {
      // не критично — замеры наберутся заново
    }
  }

  /** Останавливает таймеры и сбрасывает замеры (dispose/HMR). */
  dispose(): void {
    this.stopSampling()
    if (this.writeTimer) {
      clearTimeout(this.writeTimer)
      this.writeTimer = null
    }
    this.flush()
  }
}
