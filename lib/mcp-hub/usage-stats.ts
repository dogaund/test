/**
 * Аналитика потребления контекста: хаб видит каждый вызов и считает, сколько
 * символов реально ушло агенту и сколько сэкономили чистка/дедуп/диффы/капы.
 * Показывается в дашборде как «топ пожирателей» текущей сессии хаба.
 *
 * Помимо счётчиков ТЕКУЩЕЙ сессии (обнуляются при рестарте хаба) ведётся
 * персистентная история по дням (usage-history.json): её агрегаты переживают
 * перезапуск, так что «чем хвастаться» не обнуляется вместе с процессом (ТЗ п.1).
 */

import { loadCacheFile, saveCacheDebounced } from "./cache-store"

/** Файл персистентной посуточной истории экономии (переживает рестарт хаба). */
const USAGE_HISTORY_FILE = "usage-history.json"
/** Сколько дней истории храним (скользящее окно) — годовой горизонт «похвастаться». */
const USAGE_HISTORY_MAX_DAYS = 366

/**
 * Агрегаты экономии за один календарный день (локальная дата YYYY-MM-DD).
 * Накапливаются поверх рестартов хаба; единица «за всё время» — их сумма.
 */
export interface DailyUsage {
  /** Локальная дата в формате YYYY-MM-DD. */
  date: string
  calls: number
  rawChars: number
  sentChars: number
  savedChars: number
  cacheHits: number
  dedupHits: number
  diffHits: number
  /** Сэкономлено символов по каждому правилу за день (minify/dedup/diff/…). */
  ruleSaved: Partial<Record<CleanupRule, number>>
}

/** Суммарные показатели за всё время (по всей сохранённой истории). */
export interface AllTimeUsage {
  /** Первый день с данными (YYYY-MM-DD) или null, если истории нет. */
  since: string | null
  days: number
  calls: number
  rawChars: number
  sentChars: number
  savedChars: number
  cacheHits: number
  dedupHits: number
  diffHits: number
}

export interface ToolUsage {
  server: string
  tool: string
  calls: number
  /** Сырые символы, которые вернул downstream-сервер (до обработки хабом). */
  rawChars: number
  /** Символы, реально отданные агенту (после чистки/дедупа/обрезки). */
  sentChars: number
  /** rawChars − sentChars (что сэкономил хаб). */
  savedChars: number
  cacheHits: number
  dedupHits: number
  diffHits: number
}

/**
 * Правила экономии, по которым считается «байт до / байт после» (ТЗ п.6).
 * Первые пять — из ТЗ; остальные — сопутствующие правила чистки, полезно
 * видеть их вклад отдельно.
 */
export type CleanupRule =
  | "minify"
  | "tsv"
  | "dedup"
  | "diff"
  | "noiseFilter"
  | "ansi"
  | "base64"
  | "stacktrace"
  | "collapse"
  | "truncate"
  // Агрессивное схлопывание списков: схема + первые N + read_more (ТЗ доп. п.1).
  | "listCap"
  // Semantic-фильтр логов по времени: только записи новее since (ТЗ доп. п.2).
  | "sinceFilter"
  // Делегирование подзадач слабым воркерам: сэкономленные дорогие токены (§10).
  | "delegate"

/** Побайтовая экономия одного правила за сессию хаба (ТЗ п.6). */
export interface RuleStat {
  rule: CleanupRule
  /** Сколько раз правило реально срабатывало (bytesBefore > bytesAfter). */
  hits: number
  /** Суммарно символов на входе правила (по срабатываниям). */
  bytesBefore: number
  /** Суммарно символов на выходе правила. */
  bytesAfter: number
  /** bytesBefore − bytesAfter. */
  saved: number
}

/** Метрики каскадного поиска search_tools (ТЗ п.7). */
export interface SearchLevelStats {
  /** Сколько запросов ответил этот уровень. */
  answered: number
  /** Средняя латентность уровня, мс (по запросам, где уровень отвечал). */
  avgLatencyMs: number
}

export interface SearchStatsSnapshot {
  totalSearches: number
  byLevel: { l0: SearchLevelStats; l1: SearchLevelStats; l2: SearchLevelStats }
  /** Скор топ-результата последнего поиска (null — поисков ещё не было). */
  lastTopScore: number | null
  /**
   * Главная метрика качества: после search_tools модель вызвала тул,
   * которого НЕ было в топ-3 выдачи. Основа тюнинга порогов и словаря.
   */
  misses: number
  /** Состояние семантического уровня: idle/loading/ready/failed/disabled. */
  semanticState: string
  /** Сколько весов модели лежит на диске в байтах (0 — на диске ничего нет). */
  semanticDiskBytes: number
}

/** Исход делегированной задачи для метрик (§10). */
export interface DelegateMetric {
  providerId: string
  outcome: "done" | "failed" | "escalated"
  workerTokensIn: number
  workerTokensOut: number
  /** Стоимость в USD (0 при freeTokens). */
  cost: number
  iterations: number
  /** Оценка сэкономленных дорогих токенов оркестратора (§10, консервативно). */
  savedChars: number
  /** Ключ «класса» задачи — отсортированный whitelist (для success rate по классам). */
  classKey: string
}

/** Агрегаты делегирования по одному провайдеру (§10). */
export interface DelegateProviderStat {
  providerId: string
  done: number
  failed: number
  escalated: number
  /** done / (done+failed+escalated). */
  successRate: number
  workerTokensIn: number
  workerTokensOut: number
  cost: number
  savedChars: number
  avgIterations: number
}

/** Success rate по «классу» задачи (ключ — отсортированный whitelist). */
export interface DelegateClassStat {
  classKey: string
  done: number
  failed: number
  escalated: number
  successRate: number
  savedChars: number
}

export interface DelegateSnapshot {
  totalTasks: number
  done: number
  failed: number
  escalated: number
  /** Суммарно сэкономлено дорогих токенов оркестратора (символы), нижняя оценка. */
  savedChars: number
  providers: DelegateProviderStat[]
  classes: DelegateClassStat[]
  /**
   * Сколько задач отклонено гейтом по ОЗУ. НЕ входит в totalTasks: эти задачи не
   * создавались и по ним нет ни провайдера, ни исхода.
   */
  lowMemoryRefusals: number
}

export interface UsageSnapshot {
  totalCalls: number
  totalRawChars: number
  totalSentChars: number
  totalSavedChars: number
  cacheHits: number
  dedupHits: number
  diffHits: number
  /** Топ инструментов по отданным агенту символам (по убыванию). */
  top: ToolUsage[]
  /** Побайтовая экономия по каждому правилу (minify/TSV/dedup/diff/noise-filter…), ТЗ п.6. */
  rules: RuleStat[]
  /** Метрики каскадного поиска тулов. */
  search: SearchStatsSnapshot
  /** Посуточная история экономии (по возрастанию даты), переживает рестарт хаба (ТЗ п.1). */
  history: DailyUsage[]
  /** Суммарные показатели за всё время (по всей истории). */
  allTime: AllTimeUsage
  /** Метрики делегирования подзадач слабым воркерам (§10). */
  delegate: DelegateSnapshot
}

/** Внутренний накопитель по провайдеру делегирования. */
interface DelegateProviderAcc {
  done: number
  failed: number
  escalated: number
  workerTokensIn: number
  workerTokensOut: number
  cost: number
  savedChars: number
  totalIterations: number
  tasks: number
}

/** Внутренний накопитель по классу задачи. */
interface DelegateClassAcc {
  done: number
  failed: number
  escalated: number
  savedChars: number
}

interface LevelAccumulator {
  answered: number
  totalLatencyMs: number
}

export class UsageStats {
  private byTool = new Map<string, ToolUsage>()
  private byRule = new Map<CleanupRule, RuleStat>()
  private searchLevels: [LevelAccumulator, LevelAccumulator, LevelAccumulator] = [
    { answered: 0, totalLatencyMs: 0 },
    { answered: 0, totalLatencyMs: 0 },
    { answered: 0, totalLatencyMs: 0 },
  ]
  private searchTotal = 0
  private searchMisses = 0
  private lastTopScore: number | null = null
  private semanticState = "idle"
  private semanticDiskBytes = 0
  /** Персистентная посуточная история (ключ — YYYY-MM-DD). Переживает рестарт хаба. */
  private history = new Map<string, DailyUsage>()
  /** Агрегаты делегирования по провайдеру (сессия хаба). */
  private delegateProviders = new Map<string, DelegateProviderAcc>()
  /** Агрегаты делегирования по классу задачи (отсортированный whitelist). */
  private delegateClasses = new Map<string, DelegateClassAcc>()
  /** Сколько задач гейт отклонил из-за нехватки ОЗУ (сессия хаба). */
  private lowMemoryRefusals = 0

  constructor() {
    this.loadHistory()
  }

  exportState(): Record<string, unknown> {
    return Object.fromEntries(Object.entries(this).map(([key, value]) =>
      [key, value instanceof Map ? { mapEntries: [...value.entries()] } : value]))
  }

  restoreState(state: Record<string, unknown>): void {
    // Рефлексивное восстановление собственных полей (ключи — Object.keys(this)):
    // чтение/запись через Reflect, без приведения экземпляра к словарю.
    for (const key of Object.keys(this)) {
      if (!Object.hasOwn(state, key)) continue
      const current: unknown = Reflect.get(this, key)
      const value = state[key]
      if (current instanceof Map) {
        const entries = (value as { mapEntries?: unknown })?.mapEntries
        if (Array.isArray(entries) && entries.every((entry) => Array.isArray(entry) && entry.length === 2)) {
          Reflect.set(this, key, new Map(entries))
        }
      } else if (Array.isArray(current) && Array.isArray(value)) Reflect.set(this, key, value)
      else if (typeof current === "number" && typeof value === "number" && Number.isFinite(value)) Reflect.set(this, key, value)
      else if (typeof current === "string" && typeof value === "string") Reflect.set(this, key, value)
      else if (current === null && (value === null || typeof value === "number")) Reflect.set(this, key, value)
    }
  }

  /** Загружает сохранённую историю с диска (усечённо до окна хранения). */
  private loadHistory() {
    const stored = loadCacheFile<DailyUsage[]>(USAGE_HISTORY_FILE)
    if (!Array.isArray(stored)) return
    // Усечение до окна хранения: берём только последние USAGE_HISTORY_MAX_DAYS
    // дней (по дате), иначе разросшийся файл загрузился бы целиком, а вытеснение
    // в today() удаляет лишь по одной записи при наступлении нового дня.
    const recent = stored
      .filter((e): e is DailyUsage => Boolean(e) && typeof e.date === "string")
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-USAGE_HISTORY_MAX_DAYS)
    for (const entry of recent) {
      if (entry && typeof entry.date === "string") {
        this.history.set(entry.date, {
          date: entry.date,
          calls: entry.calls ?? 0,
          rawChars: entry.rawChars ?? 0,
          sentChars: entry.sentChars ?? 0,
          savedChars: entry.savedChars ?? 0,
          cacheHits: entry.cacheHits ?? 0,
          dedupHits: entry.dedupHits ?? 0,
          diffHits: entry.diffHits ?? 0,
          ruleSaved: entry.ruleSaved && typeof entry.ruleSaved === "object" ? { ...entry.ruleSaved } : {},
        })
      }
    }
  }

  /** Локальная дата (YYYY-MM-DD) для группировки истории по дням. */
  private todayKey(): string {
    const d = new Date()
    const p = (n: number) => String(n).padStart(2, "0")
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }

  /** Возвращает (создавая при необходимости) запись истории за сегодня. */
  private today(): DailyUsage {
    const key = this.todayKey()
    let entry = this.history.get(key)
    if (!entry) {
      entry = {
        date: key,
        calls: 0,
        rawChars: 0,
        sentChars: 0,
        savedChars: 0,
        cacheHits: 0,
        dedupHits: 0,
        diffHits: 0,
        ruleSaved: {},
      }
      this.history.set(key, entry)
      // Держим скользящее окно: старые дни за горизонтом хранения выкидываем.
      if (this.history.size > USAGE_HISTORY_MAX_DAYS) {
        const oldest = [...this.history.keys()].sort()[0]
        if (oldest) this.history.delete(oldest)
      }
    }
    return entry
  }

  /** Отложенно (debounce) сбрасывает историю на диск. */
  private persistHistory() {
    saveCacheDebounced(USAGE_HISTORY_FILE, () =>
      [...this.history.values()].sort((a, b) => a.date.localeCompare(b.date)),
    )
  }

  /** Регистрирует один вызов search_tools: уровень-ответчик, топ-скор, латентность уровня. */
  recordSearch(level: 0 | 1 | 2, topScore: number, levelLatencyMs: number) {
    this.searchTotal++
    this.lastTopScore = topScore
    const acc = this.searchLevels[level]
    acc.answered++
    acc.totalLatencyMs += levelLatencyMs
  }

  /** Промах поиска: модель вызвала тул, которого не было в топ-3 последней выдачи. */
  recordSearchMiss() {
    this.searchMisses++
  }

  setSemanticState(state: string) {
    this.semanticState = state
  }

  /**
   * Размер весов модели на диске. Считается вызывающей стороной по событиям
   * (старт, загрузка, удаление), а не на каждый снапшот: обход каталога — это
   * синхронные stat-вызовы, а снапшот дёргается опросом раз в 5 секунд.
   */
  setSemanticDiskBytes(bytes: number) {
    this.semanticDiskBytes = bytes
  }

  /**
   * Регистрирует срабатывание правила экономии: «байт до / байт после» (ТЗ п.6).
   * Ничего не пишет, если правило не дало выигрыша (before ≤ after) — так в
   * статистику попадают только реально сработавшие правила.
   */
  recordRule(rule: CleanupRule, bytesBefore: number, bytesAfter: number) {
    if (!(bytesBefore > bytesAfter)) return
    let entry = this.byRule.get(rule)
    if (!entry) {
      entry = { rule, hits: 0, bytesBefore: 0, bytesAfter: 0, saved: 0 }
      this.byRule.set(rule, entry)
    }
    entry.hits++
    entry.bytesBefore += bytesBefore
    entry.bytesAfter += bytesAfter
    entry.saved += bytesBefore - bytesAfter
    // Дублируем экономию правила в посуточную историю (переживает рестарт).
    const day = this.today()
    day.ruleSaved[rule] = (day.ruleSaved[rule] ?? 0) + (bytesBefore - bytesAfter)
    this.persistHistory()
  }

  /**
   * Регистрирует исход делегированной задачи (§10): счётчики провайдера и класса
   * задачи, стоимость, сэкономленные дорогие токены. Экономия дополнительно
   * попадает в таблицу правил строкой `delegate` (рядом с minify/TSV/dedup/diff).
   */
  /**
   * Задача отклонена гейтом по ОЗУ. Отдельный счётчик, а не запись через
   * recordDelegate: задачи не существовало — не было ни провайдера, ни токенов,
   * ни итераций. Подмешивание такого отказа в статистику провайдеров испортило бы
   * их success rate отказом, к которому провайдеры отношения не имеют.
   */
  recordLowMemoryRefusal() {
    this.lowMemoryRefusals++
  }

  recordDelegate(m: DelegateMetric) {
    let prov = this.delegateProviders.get(m.providerId)
    if (!prov) {
      prov = {
        done: 0,
        failed: 0,
        escalated: 0,
        workerTokensIn: 0,
        workerTokensOut: 0,
        cost: 0,
        savedChars: 0,
        totalIterations: 0,
        tasks: 0,
      }
      this.delegateProviders.set(m.providerId, prov)
    }
    prov[m.outcome]++
    prov.tasks++
    prov.workerTokensIn += m.workerTokensIn
    prov.workerTokensOut += m.workerTokensOut
    prov.cost += m.cost
    prov.savedChars += Math.max(0, m.savedChars)
    prov.totalIterations += m.iterations

    const key = m.classKey || "(no-tools)"
    let cls = this.delegateClasses.get(key)
    if (!cls) {
      cls = { done: 0, failed: 0, escalated: 0, savedChars: 0 }
      this.delegateClasses.set(key, cls)
    }
    cls[m.outcome]++
    cls.savedChars += Math.max(0, m.savedChars)

    // Экономия делегирования как правило чистки: строка `delegate` в таблице.
    if (m.savedChars > 0) this.recordRule("delegate", m.savedChars, 0)
  }

  private delegateSnapshot(): DelegateSnapshot {
    const rate = (done: number, failed: number, escalated: number): number => {
      const total = done + failed + escalated
      return total > 0 ? Math.round((done / total) * 1000) / 1000 : 0
    }
    const providers: DelegateProviderStat[] = [...this.delegateProviders.entries()]
      .map(([providerId, a]) => ({
        providerId,
        done: a.done,
        failed: a.failed,
        escalated: a.escalated,
        successRate: rate(a.done, a.failed, a.escalated),
        workerTokensIn: a.workerTokensIn,
        workerTokensOut: a.workerTokensOut,
        cost: Math.round(a.cost * 1e6) / 1e6,
        savedChars: a.savedChars,
        avgIterations: a.tasks > 0 ? Math.round((a.totalIterations / a.tasks) * 100) / 100 : 0,
      }))
      .sort((x, y) => y.savedChars - x.savedChars)
    const classes: DelegateClassStat[] = [...this.delegateClasses.entries()]
      .map(([classKey, a]) => ({
        classKey,
        done: a.done,
        failed: a.failed,
        escalated: a.escalated,
        successRate: rate(a.done, a.failed, a.escalated),
        savedChars: a.savedChars,
      }))
      .sort((x, y) => y.savedChars - x.savedChars)
    const totals = providers.reduce(
      (acc, p) => {
        acc.done += p.done
        acc.failed += p.failed
        acc.escalated += p.escalated
        acc.savedChars += p.savedChars
        return acc
      },
      { done: 0, failed: 0, escalated: 0, savedChars: 0 },
    )
    return {
      totalTasks: totals.done + totals.failed + totals.escalated,
      done: totals.done,
      failed: totals.failed,
      escalated: totals.escalated,
      savedChars: totals.savedChars,
      providers,
      classes,
      lowMemoryRefusals: this.lowMemoryRefusals,
    }
  }

  record(
    server: string,
    tool: string,
    data: { rawChars: number; sentChars: number; cacheHit?: boolean; dedupHit?: boolean; diffHit?: boolean },
  ) {
    const key = `${server}__${tool}`
    let entry = this.byTool.get(key)
    if (!entry) {
      entry = {
        server,
        tool,
        calls: 0,
        rawChars: 0,
        sentChars: 0,
        savedChars: 0,
        cacheHits: 0,
        dedupHits: 0,
        diffHits: 0,
      }
      this.byTool.set(key, entry)
    }
    entry.calls++
    entry.rawChars += data.rawChars
    entry.sentChars += data.sentChars
    entry.savedChars += Math.max(0, data.rawChars - data.sentChars)
    if (data.cacheHit) entry.cacheHits++
    if (data.dedupHit) entry.dedupHits++
    if (data.diffHit) entry.diffHits++

    // Тот же вызов копится в посуточную историю (переживает рестарт хаба, ТЗ п.1).
    const day = this.today()
    day.calls++
    day.rawChars += data.rawChars
    day.sentChars += data.sentChars
    day.savedChars += Math.max(0, data.rawChars - data.sentChars)
    if (data.cacheHit) day.cacheHits++
    if (data.dedupHit) day.dedupHits++
    if (data.diffHit) day.diffHits++
    this.persistHistory()
  }

  snapshot(topN = 10): UsageSnapshot {
    const all = [...this.byTool.values()]
    const sum = (fn: (u: ToolUsage) => number) => all.reduce((acc, u) => acc + fn(u), 0)
    return {
      totalCalls: sum((u) => u.calls),
      totalRawChars: sum((u) => u.rawChars),
      totalSentChars: sum((u) => u.sentChars),
      totalSavedChars: sum((u) => u.savedChars),
      cacheHits: sum((u) => u.cacheHits),
      dedupHits: sum((u) => u.dedupHits),
      diffHits: sum((u) => u.diffHits),
      top: all.sort((a, b) => b.sentChars - a.sentChars).slice(0, topN),
      rules: [...this.byRule.values()].sort((a, b) => b.saved - a.saved),
      search: this.searchSnapshot(),
      history: this.historySnapshot(),
      allTime: this.allTimeSnapshot(),
      delegate: this.delegateSnapshot(),
    }
  }

  /** Посуточная история по возрастанию даты (копия — вызывающий не мутирует внутреннее состояние). */
  historySnapshot(): DailyUsage[] {
    return [...this.history.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({ ...d, ruleSaved: { ...d.ruleSaved } }))
  }

  /** Сумма всех дней истории — показатели «за всё время». */
  allTimeSnapshot(): AllTimeUsage {
    const days = this.historySnapshot()
    const acc: AllTimeUsage = {
      since: days.length > 0 ? days[0].date : null,
      days: days.length,
      calls: 0,
      rawChars: 0,
      sentChars: 0,
      savedChars: 0,
      cacheHits: 0,
      dedupHits: 0,
      diffHits: 0,
    }
    for (const d of days) {
      acc.calls += d.calls
      acc.rawChars += d.rawChars
      acc.sentChars += d.sentChars
      acc.savedChars += d.savedChars
      acc.cacheHits += d.cacheHits
      acc.dedupHits += d.dedupHits
      acc.diffHits += d.diffHits
    }
    return acc
  }

  private searchSnapshot(): SearchStatsSnapshot {
    const level = (i: 0 | 1 | 2): SearchLevelStats => {
      const acc = this.searchLevels[i]
      return {
        answered: acc.answered,
        avgLatencyMs: acc.answered > 0 ? Math.round((acc.totalLatencyMs / acc.answered) * 100) / 100 : 0,
      }
    }
    return {
      totalSearches: this.searchTotal,
      byLevel: { l0: level(0), l1: level(1), l2: level(2) },
      lastTopScore: this.lastTopScore,
      misses: this.searchMisses,
      semanticState: this.semanticState,
      semanticDiskBytes: this.semanticDiskBytes,
    }
  }

  reset() {
    this.byTool.clear()
    this.byRule.clear()
    this.searchLevels = [
      { answered: 0, totalLatencyMs: 0 },
      { answered: 0, totalLatencyMs: 0 },
      { answered: 0, totalLatencyMs: 0 },
    ]
    this.searchTotal = 0
    this.searchMisses = 0
    this.lastTopScore = null
    // Сессионные агрегаты делегирования сбрасываются вместе со счётчиками сессии.
    this.delegateProviders.clear()
    this.delegateClasses.clear()
    this.lowMemoryRefusals = 0
    // semanticState НЕ сбрасываем: состояние модели живёт независимо от
    // счётчиков сессии (модель остаётся загруженной после reset статистики).
    // history ТОЖЕ НЕ сбрасываем: посуточные агрегаты должны переживать и
    // рестарт хаба, и сброс сессионной статистики (ТЗ п.1 — «чем хвастаться»).
  }
}
