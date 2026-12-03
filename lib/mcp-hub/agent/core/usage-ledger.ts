import type { LLMProvider } from "../../delegate/types"
import { RequestAdmissionError, type AttemptInfo } from "../../delegate/request-admission"

/**
 * ТЗ V39-06: журнал расходов ЦЕЛИ (UsageLedger).
 *
 * Разделены три ограничения разной природы:
 *  - физическое окно/байты запроса — проверяет допуск попытки
 *    (core/prepared-request.ts), сюда не входит;
 *  - ВХОДНОЙ ЗАЩИТНЫЙ БЮДЖЕТ — сырые входные токены (одинаковая единица для
 *    любых тарифов и аренд; взвешенные по тарифу единицы разных аренд
 *    НЕ складываются как одна «полная цена»);
 *  - ДЕНЕЖНЫЙ ЛИМИТ — доллары по тарифу аренды; неизвестный тариф — это
 *    неизвестность, а не бесплатное выполнение.
 *
 * Журнал живёт на ЦЕЛЬ (goalId): новый ход по той же цели (автопродолжение,
 * повтор после сбоя, смена аренды) НЕ получает бюджет заново. Каналы: main,
 * auxiliary (сводка/надзиратель/vision/сжатие), child (делегирование).
 *
 * Резерв делается ДО транспорта на КАЖДУЮ попытку, включая первую и повторы
 * адаптера; снимается при локальном отказе; сверяется с фактом. Отправленная
 * попытка без отчёта usage остаётся в журнале по оценке (basis "unknown") —
 * она не бесплатна. Все операции синхронны: две конкурирующие резервации
 * одного хода не могут израсходовать один остаток дважды.
 */

export type LedgerChannel = "main" | "auxiliary" | "child"
export type LedgerBasis = "reserved" | "confirmed" | "estimate" | "unknown"

export interface LedgerEntry {
  id: number
  channel: LedgerChannel
  lease: string
  /** Вход: зарезервировано → фактически (confirmed) / по оценке. */
  inputTokens: number
  basis: LedgerBasis
  /** Деньги: null — тариф/usage неизвестны. */
  cost: number | null
  at: number
}

export interface UsageLedgerState {
  goalId: string
  createdAt: number
  nextId: number
  /** Закрытые записи сворачиваются в итоги (журнал не растёт бесконечно). */
  totals: {
    confirmedInput: number
    estimatedInput: number
    unknownInput: number
    attempts: number
    unknownAttempts: number
    cost: number
    costUnknownAttempts: number
    byChannel: Record<LedgerChannel, number>
  }
  /** Открытые резервы (в полёте). */
  open: LedgerEntry[]
  /** Последние закрытые записи (для UI/диагностики), ≤ 50. */
  recent: LedgerEntry[]
}

export interface LedgerLimits {
  /** Жёсткий входной защитный бюджет цели (сырые токены). null — нет. */
  inputTokens: number | null
  /** Денежный лимит цели ($). null — нет. */
  cost: number | null
}

const RECENT_MAX = 50

export function emptyLedgerState(goalId: string, now = Date.now()): UsageLedgerState {
  return {
    goalId, createdAt: now, nextId: 1,
    totals: { confirmedInput: 0, estimatedInput: 0, unknownInput: 0, attempts: 0, unknownAttempts: 0, cost: 0, costUnknownAttempts: 0, byChannel: { main: 0, auxiliary: 0, child: 0 } },
    open: [], recent: [],
  }
}

/** Оценка цены входа + максимального выхода по тарифу аренды; null — тариф неизвестен. */
export function estimateAttemptCost(provider: LLMProvider | undefined, inputTokens: number, maxOutputTokens: number): number | null {
  if (!provider) return null
  if (provider.freeTokens) return 0
  const pricing = provider.pricing
  if (!pricing || typeof pricing.inputPer1M !== "number") return null
  const output = typeof pricing.outputPer1M === "number" ? pricing.outputPer1M : pricing.inputPer1M
  return (inputTokens * pricing.inputPer1M + Math.max(0, maxOutputTokens) * output) / 1_000_000
}

/** Оценка входных токенов сериализованного тела: base64-изображения считаются по vision-тарифу, а не по символам. */
export function estimateBodyInputTokens(body: unknown): number {
  let images = 0
  let text: string
  try {
    text = JSON.stringify(body, (_key, value) => {
      if (typeof value === "string" && value.length > 2_000 && /^(?:data:[\w/+.-]+;base64,)?[A-Za-z0-9+/=\s]+$/.test(value.slice(0, 4_000))) { images++; return "" }
      return value
    }) ?? ""
  } catch { text = "" }
  // ~3.5 символа на токен с запасом под кириллицу/JSON — консервативно.
  return Math.ceil(text.length / 3) + images * 1_600
}

export class UsageLedger {
  readonly state: UsageLedgerState
  private readonly limits: () => LedgerLimits

  constructor(state: UsageLedgerState, limits: () => LedgerLimits) {
    this.state = state
    this.limits = limits
  }

  /** Вход, занятый целью: подтверждённое + оценки + неизвестное + открытые резервы. */
  usedInput(): number {
    const t = this.state.totals
    return t.confirmedInput + t.estimatedInput + t.unknownInput + this.state.open.reduce((n, e) => n + e.inputTokens, 0)
  }

  usedCost(): { value: number; unknown: boolean } {
    const openCost = this.state.open.reduce((n, e) => n + (e.cost ?? 0), 0)
    return { value: this.state.totals.cost + openCost, unknown: this.state.totals.costUnknownAttempts > 0 || this.state.open.some(e => e.cost === null) }
  }

  /** Проверка без резерва: причина отказа или null. */
  check(inputTokens: number, cost: number | null): string | null {
    const lim = this.limits()
    if (lim.inputTokens !== null) {
      const after = this.usedInput() + inputTokens
      if (after > lim.inputTokens) return `входной бюджет цели: ${after} > ${lim.inputTokens} (занято ${this.usedInput()}, попытка ${inputTokens})`
    }
    if (lim.cost !== null) {
      if (cost === null) return "денежный лимит цели задан, но тариф аренды неизвестен — стоимость попытки не может быть ограничена"
      const used = this.usedCost()
      if (used.unknown) return "денежный лимит цели задан, но часть прошлых попыток имеет неизвестную стоимость — лимит не может быть соблюдён"
      if (used.value + cost > lim.cost) return `денежный лимит цели: $${(used.value + cost).toFixed(4)} > $${lim.cost.toFixed(4)}`
    }
    return null
  }

  /** Резерв ДО транспорта. Возвращает id либо причину отказа. */
  reserve(channel: LedgerChannel, lease: string, inputTokens: number, cost: number | null): { id: number } | { refused: string } {
    const refusal = this.check(inputTokens, cost)
    if (refusal) return { refused: refusal }
    const entry: LedgerEntry = { id: this.state.nextId++, channel, lease, inputTokens: Math.max(0, Math.ceil(inputTokens)), basis: "reserved", cost, at: Date.now() }
    this.state.open.push(entry)
    return { id: entry.id }
  }

  /** Учёт уже состоявшегося расхода БЕЗ проверки лимита (клиент не вызвал
   *  допуск до транспорта — факт всё равно должен попасть в журнал). */
  recordUnadmitted(channel: LedgerChannel, lease: string, inputTokens: number, cost: number | null): { id: number } {
    const entry: LedgerEntry = { id: this.state.nextId++, channel, lease, inputTokens: Math.max(0, Math.ceil(inputTokens)), basis: "reserved", cost, at: Date.now() }
    this.state.open.push(entry)
    return { id: entry.id }
  }

  /** Локальный отказ (тело не отправлено) — резерв снимается целиком. */
  release(id: number): void {
    this.state.open = this.state.open.filter(e => e.id !== id)
  }

  /** Сверка с фактом. reported=false — провайдер usage не отдал: остаётся оценка. */
  settle(id: number, fact: { inputTokens?: number; reported: boolean; cost?: number | null }): void {
    const idx = this.state.open.findIndex(e => e.id === id)
    if (idx < 0) return
    const entry = this.state.open.splice(idx, 1)[0]!
    const t = this.state.totals
    t.attempts++
    if (fact.reported && typeof fact.inputTokens === "number" && Number.isFinite(fact.inputTokens) && fact.inputTokens >= 0) {
      entry.inputTokens = fact.inputTokens
      entry.basis = "confirmed"
      t.confirmedInput += fact.inputTokens
    } else {
      entry.basis = "estimate"
      t.estimatedInput += entry.inputTokens
    }
    const cost = fact.cost === undefined ? entry.cost : fact.cost
    entry.cost = cost ?? null
    if (cost === null || cost === undefined) t.costUnknownAttempts++
    else t.cost += cost
    t.byChannel[entry.channel] += entry.inputTokens
    this.pushRecent(entry)
  }

  /** Попытка отправлена, но исход неизвестен (сеть/таймаут/ошибка без usage). */
  markUnknown(id: number): void {
    const idx = this.state.open.findIndex(e => e.id === id)
    if (idx < 0) return
    const entry = this.state.open.splice(idx, 1)[0]!
    const t = this.state.totals
    t.attempts++
    t.unknownAttempts++
    entry.basis = "unknown"
    t.unknownInput += entry.inputTokens
    t.byChannel[entry.channel] += entry.inputTokens
    if (entry.cost === null) t.costUnknownAttempts++
    else t.cost += entry.cost
    this.pushRecent(entry)
  }

  private pushRecent(entry: LedgerEntry): void {
    this.state.recent.push(entry)
    if (this.state.recent.length > RECENT_MAX) this.state.recent.splice(0, this.state.recent.length - RECENT_MAX)
  }

  /**
   * Билет одного вызова модели: резерв на каждую попытку через admitAttempt,
   * сверка всех попыток по завершении. Последняя попытка получает факт,
   * предыдущие (отклонённые провайдером повторы совместимости) — unknown.
   */
  ticket(channel: LedgerChannel, lease: string, provider: LLMProvider | undefined, maxOutputTokens: number): LedgerTicket {
    return new LedgerTicket(this, channel, lease, provider, maxOutputTokens)
  }

  /** Человеческая сводка (для заметки при остановке). */
  summary(): string {
    const t = this.state.totals
    const cost = this.usedCost()
    return `цель ${this.state.goalId}: вход подтверждён ${t.confirmedInput}, по оценке ${t.estimatedInput}, неизвестно ${t.unknownInput} (${t.unknownAttempts} попыток без usage); каналы main ${t.byChannel.main} / aux ${t.byChannel.auxiliary} / child ${t.byChannel.child}; стоимость ${cost.unknown ? "≥ " : ""}$${cost.value.toFixed(4)}${cost.unknown ? " (часть тарифов неизвестна)" : ""}`
  }
}

class LedgerTicket {
  private ids: number[] = []
  constructor(private readonly ledger: UsageLedger, private readonly channel: LedgerChannel, private readonly lease: string, private readonly provider: LLMProvider | undefined, private readonly maxOutputTokens: number) {}

  /** admitAttempt-хук: резерв ДО транспорта; отказ — RequestAdmissionError("budget"). */
  admit(body: Record<string, unknown>, info: AttemptInfo): void {
    // Предыдущая попытка ушла в сеть (адаптер повторяет) — её резерв остаётся в ids.
    const tokens = estimateBodyInputTokens(body)
    const result = this.ledger.reserve(this.channel, this.lease, tokens, estimateAttemptCost(this.provider, tokens, this.maxOutputTokens))
    if ("refused" in result) throw new RequestAdmissionError("budget", `${info.index ? `повтор адаптера #${info.index}` : "запрос"} не отправлен: ${result.refused}`, info.index, info.sentAttempts)
    this.ids.push(result.id)
  }

  /** Успешный ответ: последняя попытка — факт, прежние отправленные — unknown. */
  settle(fact: { inputTokens?: number; reported: boolean; cost?: number | null }): void {
    const last = this.ids.pop()
    for (const id of this.ids) this.ledger.markUnknown(id)
    this.ids = []
    if (last !== undefined) this.ledger.settle(last, fact)
  }

  /** Ошибка: отправленные попытки — unknown (не бесплатны), неотправленная — снята. */
  fail(sentAttempts: number | undefined): void {
    const sent = Math.min(this.ids.length, sentAttempts ?? this.ids.length)
    this.ids.forEach((id, index) => (index < sent ? this.ledger.markUnknown(id) : this.ledger.release(id)))
    this.ids = []
  }

  get reservedAttempts(): number { return this.ids.length }

  /** Клиент не вызвал допуск: факт учитывается без проверки лимита. */
  recordWithoutAdmission(body: Record<string, unknown>): void {
    const tokens = estimateBodyInputTokens(body)
    this.ids.push(this.ledger.recordUnadmitted(this.channel, this.lease, tokens, estimateAttemptCost(this.provider, tokens, this.maxOutputTokens)).id)
  }
}
