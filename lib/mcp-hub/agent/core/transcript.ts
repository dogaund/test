import type { ChatMessage } from '../../protocol'
import type { AgentMessage } from '../types'
import { sourceId } from '../summary-selection'
import { protectedContext } from '../protected-context'

/**
 * ТЗ-АРХ-1, Столп 1 (§3.1–3.2): Единый источник истины по сообщениям хода.
 *
 * `TurnTranscript` — обёртка над ЖИВЫМ массивом `messages` хода (формат диска
 * не меняется), которая решает три класса багов позиционных индексов:
 *
 *  - **A-01 (`turnBaseLength`)**: принадлежность текущему ходу определяется
 *    ЛИНИЕЙ ЗАМЕЩЕНИЯ (identity + economyOriginals), а не числовой границей
 *    массива. `messages.splice(...)` в любой точке хода (компакция, Phase
 *    Checkpoint, BG-apply) больше не может сдвинуть границу «рендер истории ↔
 *    протокол хода»: `turnSlice()` возвращает строго записи текущего хода.
 *  - **A-06 (`lastUserIdx` vs `autoKick`)**: селекторы настоящего пользователя
 *    (`getLastRealUserEntry` / `getFirstRealUserEntry`) фильтруют авто-пинки,
 *    своды и служебные записи по origin, а не по одной роли.
 *  - **A-04-класс (`protectedIndices`)**: защита возвращается множеством
 *    стабильных `EntryId` — сжатие массива не сдвигает защиту.
 *
 * Смешанная сводка относится к ходу, если хотя бы один её источник новый.
 */

export type EntryId = string & { readonly __brand: 'EntryId' }

/** Строгая семантическая категория записи вместо россыпи булевых флагов. */
export type MessageOrigin =
  | 'system' // системный промпт хода (зафиксирован на старте)
  | 'user' // реальное сообщение пользователя (цель задачи + вложения)
  | 'auto-kick' // PERSIST_KICK, PERSIST_PROBE, ребуки, recovery-уведомления
  | 'phase-card' // State Card + Edit Ledger (результат Phase Checkpoint)
  | 'summary' // сводка (серверная, фоновая, ручная или emergency digest)
  | 'assistant' // ответ модели (текст / thinking / toolCalls)
  | 'tool' // результат инструмента

export interface TranscriptEntry {
  readonly id: EntryId
  readonly origin: MessageOrigin
  readonly message: ChatMessage
  /** Принадлежность текущему ходу (замена turnBaseLength). */
  readonly turnId?: string
  /** user pin или recall-pin. */
  readonly pinned?: boolean
  /** Признак финальной t=0 нормализации (economyIngested). */
  readonly ingestedAtT0?: boolean
}

/** Классификация origin по фактическим флагам сообщения (данные с диска). */
export function classifyOrigin(message: ChatMessage): MessageOrigin {
  if (message.role === 'system') return 'system'
  if (message.role === 'assistant') return 'assistant'
  if (message.role === 'tool') return 'tool'
  // user-роль: служебные механики различаются маркерами.
  if (message.economyAutoKick) return 'auto-kick'
  if (message.economySummary || message.economyEmergency) return 'summary'
  if (message.economyManual) return 'phase-card'
  return 'user'
}

/** Предикат «настоящее сообщение пользователя» — единая замена 40+ копипаст
 *  `!m.autoKick && !m.economyAutoKick && !m.economySummary` (карта §5.1). */
export function isRealUserMessage(message: ChatMessage): boolean {
  return message.role === 'user' && !message.toolName && !message.economySummary && !message.economyAutoKick && !message.economyEmergency
}

/** ТЗ-АРХ-2 (P0-3 / A-06): селекторы для ХРАНИМЫХ сообщений чата
 *  (AgentMessage[]): авто-пинк PERSIST_KICK — это role:"user" с autoKick,
 *  и поиск «последнего пользователя» по одной роли указывал на пинок,
 *  отрывая вложения/картинки реального задания от запроса. Единая точка
 *  для request-builder и всех будущих потребителей (гард R6). */
export function isRealStoredUserMessage(message: AgentMessage): boolean {
  return message.role === "user" && message.autoKick !== true
}

export function lastRealStoredUserIndex(messages: readonly AgentMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isRealStoredUserMessage(messages[index]!)) return index
  }
  return -1
}

export class TurnTranscript {
  private readonly baseIds = new Set<string>()
  private readonly meta = new Map<ChatMessage, TranscriptEntry>()
  private seq = 0

  private constructor(readonly messages: ChatMessage[], readonly turnId: string) {}

  /** Фиксирует границу хода: всё, что лежит в messages СЕЙЧАС, — история
   *  чата (рендерится заново на следующем ходе); протокол хода начинается
   *  строго после этой границы — но без числового индекса. */
  static begin(messages: ChatMessage[], turnId: string): TurnTranscript {
    const transcript = new TurnTranscript(messages, turnId)
    for (const message of messages) {
      for (const node of transcript.lineage(message)) {
        node.economySource ??= sourceId(node)
        transcript.baseIds.add(node.economySource)
      }
      transcript.register(message, undefined)
    }
    return transcript
  }

  private register(message: ChatMessage, turnId: string | undefined): TranscriptEntry {
    let entry = this.meta.get(message)
    if (!entry) {
      entry = {
        id: `e${++this.seq}` as EntryId,
        origin: classifyOrigin(message),
        message,
        turnId,
        pinned: message.economyPinned === true,
        ingestedAtT0: message.economyIngested === true,
      }
      this.meta.set(message, entry)
    }
    return entry
  }

  /** Дочитка объектов, попавших в массив напрямую (push/splice вне методов
   *  транскрипта — компакция, applyBackgroundReady, pushAutoKickUser). */
  private sync(): void {
    for (const message of this.messages) if (!this.meta.has(message)) this.register(message, this.isTurnEntry(message) ? this.turnId : undefined)
  }

  /** Цепочка замещения: маркер компакции → исходное сообщение → сырой
   *  t=0-оригинал. Защищена от циклов. */
  private lineage(message: ChatMessage): ChatMessage[] {
    const chain: ChatMessage[] = []
    const seen = new Set<ChatMessage>()
    const pending = [message]
    while (pending.length) {
      const current = pending.pop()!
      if (seen.has(current)) continue
      seen.add(current)
      chain.push(current)
      for (const original of current.economyOriginals ?? []) pending.push(original)
    }
    return chain
  }

  isTurnEntry(message: ChatMessage): boolean {
    const nodes = this.lineage(message)
    const leaves = nodes.filter(node => !node.economyOriginals?.length)
    return (leaves.length ? leaves : nodes).some(node => !node.economySource || !this.baseIds.has(node.economySource))
  }

  patchAt(index: number, patch: Partial<ChatMessage>): void {
    const previous = this.messages[index]
    this.replaceAt(index, { ...previous, ...patch, economySource: previous.economySource })
  }

  /** Добавление записи (пуш в живой массив + регистрация метаданных). */
  append(message: ChatMessage, origin?: MessageOrigin): void {
    this.messages.push(message)
    const entry = this.register(message, this.turnId)
    if (origin && entry.origin !== origin) this.meta.set(message, { ...entry, origin })
  }

  /** Точечная замена (stale-masking/skeleton) — сохраняет id и turnId. */
  replaceAt(index: number, replacement: ChatMessage): void {
    const old = this.messages[index]
    replacement.economySource ??= old.economySource
    const previous = this.meta.get(old)
    this.messages[index] = replacement
    const entry = this.register(replacement, previous ? previous.turnId : this.turnId)
    if (previous && entry.id !== previous.id) this.meta.set(replacement, { ...entry, id: previous.id })
  }

  /** Замена диапазона сводкой (summary / emergency-digest). */
  replaceRange(from: number, to: number, replacement: ChatMessage): void {
    this.messages.splice(from, to - from, replacement)
    this.register(replacement, this.turnId)
  }

  /** Полная замена содержимого живого массива (компакция / BG-apply /
   *  Phase Checkpoint). Единая точка splice для session.ts: замещённые
   *  записи истории остаются историей по линии замещения, новые объекты
   *  становятся записями хода. Числовой индекс границы НЕ участвует —
   *  именно здесь закрывается класс A-01 (сдвиг turnBaseLength). */
  replaceAll(...items: ChatMessage[]): void {
    this.messages.splice(0, this.messages.length, ...items)
    for (const item of items) this.register(item, this.isTurnEntry(item) ? this.turnId : undefined)
  }

  /** Срез текущего хода — строгая замена `messages.slice(turnBaseLength)`. */
  turnSlice(): ChatMessage[] {
    this.sync()
    return this.messages.filter(message => this.isTurnEntry(message))
  }

  /** Инвариант A-09 (§3.2.5): за tool-результатом не должно идти настоящее
   *  user-сообщение без промежуточного assistant. Используется в тестах и
   *  валидатором протокола. */
  static realUserAfterTool(messages: ChatMessage[]): boolean {
    let lastRole: 'assistant' | 'user' | 'tool' | undefined
    for (const message of messages) {
      if (message.role === 'user' && lastRole === 'tool' && isRealUserMessage(message)) return true
      if (message.role === 'assistant' || message.role === 'user' || message.role === 'tool') lastRole = message.role
    }
    return false
  }

  /** Полный вид записей (SSOT для инспекторов и тестов). */
  entries(): TranscriptEntry[] {
    this.sync()
    return this.messages.map(message => this.register(message, this.turnId))
  }

  entryId(message: ChatMessage): EntryId {
    return this.register(message, this.turnId).id
  }

  /** Последнее НАСТОЯЩЕЕ сообщение пользователя (A-06): авто-пинки, своды и
   *  служебные записи не выдаёт себя за задание. */
  getLastRealUserEntry(): ChatMessage | undefined {
    this.sync()
    for (let index = this.messages.length - 1; index >= 0; index--) {
      if (isRealUserMessage(this.messages[index])) return this.messages[index]
    }
    return undefined
  }

  /** Исходная цель чата — для Phase Checkpoint и Supervisor. */
  getFirstRealUserEntry(): ChatMessage | undefined {
    this.sync()
    return this.messages.find(isRealUserMessage)
  }

  /** Защищённые записи — множество стабильных EntryId (A-04-класс):
   *  последующие splice/replaceRange не сдвигают защиту. */
  protectedEntryIds(target?: number): ReadonlySet<EntryId> {
    this.sync()
    const indices = protectedContext(this.messages, target)
    const ids = new Set<EntryId>()
    for (const index of indices) {
      const entry = this.meta.get(this.messages[index])
      if (entry) ids.add(entry.id)
    }
    return ids
  }

  isProtectedEntry(message: ChatMessage, protectedIds: ReadonlySet<EntryId>): boolean {
    this.sync()
    const entry = this.meta.get(message)
    return entry !== undefined && protectedIds.has(entry.id)
  }

  /**
   * Post-condition валидатор протокола (§3.2.5). Вызывается перед отправкой
   * запроса в llm-client и при captureTurnProtocol:
   *  - каждый assistant с toolCalls имеет полный набор tool-ответов до
   *    следующего user/assistant (нет незакрытых toolCalls);
   *  - нет висячих tool без родительского toolCallId;
   *  - после tool не идёт настоящее user-сообщение без промежуточного
   *    assistant (перехватывает A-09 как жёсткий инвариант).
   */
  assertProtocolIntegrity(): { ok: boolean; problems: string[] } {
    this.sync()
    const problems: string[] = []
    const pending = new Set<string>()
    let lastRole: 'assistant' | 'user' | 'tool' | undefined
    this.messages.forEach((message, index) => {
      for (const call of message.toolCalls ?? []) pending.add(call.id)
      if (message.role === 'tool') {
        if (!pending.has(message.toolCallId ?? '')) problems.push(`dangling tool result at ${index}`)
        else pending.delete(message.toolCallId ?? '')
      }
      if (message.role === 'user' && lastRole === 'tool') {
        // ТЗ-АРХ-2 (P0-6 / A-09): ЛЮБОЕ user-сообщение после tool-результата —
        // нарушение порядка assistant(tool_use) → tool_result → assistant →
        // user, включая авто-пинк: на проводе провайдера economyAutoKick —
        // обычное role:"user" и вызывает HTTP 400 / обрыв reasoning.
        problems.push(`user message right after tool result at ${index} (missing assistant)`)
      }
      if (message.role === 'assistant' || message.role === 'user' || message.role === 'tool') lastRole = message.role
    })
    if (pending.size > 0) problems.push(`unclosed toolCalls: ${[...pending].join(', ')}`)
    return { ok: problems.length === 0, problems }
  }
}
