import type { ChatMessage, ToolDef } from '../protocol'
import { sourceId, fullSourceId } from './summary-selection'
import { estimateTextTokens } from './token-estimate'

export const CONTEXT_RECALL_TOOL: ToolDef = {
  // ARCH7 7.6 (§4.2): единый recall; context__recall/read_result — алиасы (isRecallToolName).
  name: 'recall',
  description: 'Дочитать полный исходник сокращённого результата по id из маркера [recall:id …], не повторяя исходное действие. offset/limit — символы либо строки при unit:"lines" (offset с 0); pattern — поиск подстроки с исходными номерами строк; images:true — сохранённые изображения; для длинной строки продолжай с nextOffset/nextLineOffset (lineOffset). Данные исторические: актуальный текст файла — перечитай.',
  // ARCH7 7.6 (R29): схема — только частые параметры; lineOffset принимается, но не публикуется.
  inputSchema: { type: 'object', properties: { id: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1 }, unit: { type: 'string', enum: ['chars', 'lines'] }, pattern: { type: 'string' }, images: { type: 'boolean' } }, required: ['id'] },
}

export function releaseRecallPins(messages: ChatMessage[]): ChatMessage[] {
  return messages.map(message => ({ ...message, ...(message.economyRecallPinned ? { economyPinned: false, economyRecallPinned: undefined } : {}), ...(message.economyOriginals ? { economyOriginals: releaseRecallPins(message.economyOriginals) } : {}) }))
}

export function findRecallSource(messages: ChatMessage[], id: unknown): ChatMessage | undefined {
  if (typeof id !== 'string' || !/^(?:art_)?[a-f0-9]{8,64}$/.test(id)) throw new Error('Нужен source ID из маркера контекста')
  const seen = new Set<ChatMessage>()
  const find = (source: ChatMessage[]): ChatMessage | undefined => {
    for (const message of source) {
      if (seen.has(message)) continue
      seen.add(message)
      const original = message.economyOriginals && find(message.economyOriginals)
      if (original) return original
      if (sourceId(message) === id || fullSourceId(message)===id || message.economyAliases?.includes(id)) return message
    }
  }
  return find(messages)
}

export function recallSource(messages: ChatMessage[], args: Record<string, unknown>, readArtifact?: (id: string) => string | null, freeTokens = Infinity, resultCap = 16000, count = estimateTextTokens): string {
  const pageBudget = args.limit === undefined ? Math.min(.25 * freeTokens, resultCap) : .5 * freeTokens
  const offset = args.offset ?? 0, limit = args.limit, lineOffset = args.lineOffset ?? 0
  if (!Number.isSafeInteger(offset) || (offset as number) < 0 || !Number.isSafeInteger(lineOffset) || (lineOffset as number) < 0 || limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1)) throw new Error('Некорректные offset/limit/lineOffset')
  if (args.unit !== undefined && args.unit !== 'chars' && args.unit !== 'lines') throw new Error('unit должен быть chars или lines')
  if (args.pattern !== undefined && (typeof args.pattern !== 'string' || args.pattern.length > 500)) throw new Error('Некорректный pattern')
  if (typeof args.id !== 'string' || !/^(?:art_)?[a-f0-9]{8,64}$/.test(args.id)) throw new Error('Нужен source ID из маркера контекста')
  const artifact = args.id.startsWith('art_') ? readArtifact?.(args.id) : undefined
  let message = artifact != null ? { role: 'tool' as const, content: artifact } : findRecallSource(messages, args.id)
  // ТЗ-3 (B1, дефект D-01): 8-символьные hex-записи ResultStore от bash-filter.
  // Раньше ветка host.readArtifact(id, chat.id) из session.ts не вызывалась
  // никогда: не-art_ id сразу уходил в findRecallSource (16-символьные
  // sourceId сообщений), совпадений не было — «Источник недоступен» и накрутка
  // recallMiss. Сначала ищем сообщение (штатный recall сжатых сообщений и их
  // economyAliases), затем — сохранённый полный вывод команды; дальше —
  // штатная пагинация (offset/limit/lineOffset/unit/pattern) по тексту.
  if (message == null && !args.id.startsWith('art_') && /^[a-f0-9]{8,64}$/.test(args.id)) {
    const stored = readArtifact?.(args.id)
    if (stored != null) message = { role: 'tool' as const, content: stored }
  }
  if (!message) throw new Error('Источник недоступен или артефакт удалён. Не считай его содержимое известным.')
  const full = message.economyArtifactId ? readArtifact?.(message.economyArtifactId) : undefined
  if (message.economyArtifactId && full == null) throw new Error('Полный источник недоступен; не считай усечённый результат полным.')
  const text = (full ?? message.content) + (message.toolCalls?.length ? '\nВызовы: ' + JSON.stringify(message.toolCalls) : '')
  const fit = (maximum: number, render: (end: number) => string): number => {
    let low = 0, high = maximum
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (count(render(mid)) <= pageBudget) low = mid
      else high = mid - 1
    }
    return low
  }
  if (args.unit === 'lines' || args.pattern) {
    const lines = text.split('\n'), start = Math.min(offset as number, lines.length)
    const pattern = typeof args.pattern === 'string' ? args.pattern.toLowerCase() : ''
    const indices: number[] = []
    for (let index = start; index < lines.length && indices.length < (limit as number ?? Infinity); index++) {
      if (!pattern || lines[index].toLowerCase().includes(pattern)) indices.push(index)
    }
    const nextMatch = (after: number) => {
      for (let index = after; index < lines.length; index++) if (!pattern || lines[index].toLowerCase().includes(pattern)) return index
      return null
    }
    const render = (length: number) => {
      const selected = indices.slice(0, length)
      const next = nextMatch(selected.length ? selected.at(-1)! + 1 : start)
      const body = selected.map((index, position) => `${index + 1}: ${lines[index].slice(position === 0 && index === start ? lineOffset as number : 0)}`).join('\n')
      return `[Исторический источник ${args.id}; строки (offset с 0); всего ${lines.length}; nextOffset: ${next ?? 'null'}; nextLineOffset: 0]\n${body}`
    }
    const length = fit(indices.length, render)
    if (length || !indices.length) {
      const page = render(length)
      if (count(page) > pageBudget) throw new Error('Недостаточно места для страницы recall; сначала освободи контекст')
      return page
    }
    const index = indices[0], from = index === start ? lineOffset as number : 0, line = lines[index]
    const fragment = (size: number) => `[Исторический источник ${args.id}; строка ${index + 1} (часть); nextOffset: ${from + size < line.length ? index : nextMatch(index + 1) ?? 'null'}; nextLineOffset: ${from + size < line.length ? from + size : 0}]\n${index + 1}: ${line.slice(from, from + size)}`
    let size = fit(Math.max(0, line.length - from), fragment)
    if (size && /[\uD800-\uDBFF]/.test(line[from + size - 1])) size--
    if (!size) throw new Error('Недостаточно места для страницы recall; сначала освободи контекст')
    return fragment(size)
  }
  const from = Math.min(offset as number, text.length), maximum = Math.min(text.length - from, limit as number ?? Infinity)
  const render = (size: number) => `[Исторический источник ${args.id}; символы ${from}–${from + size} из ${text.length}; nextOffset: ${from + size < text.length ? from + size : 'null'}]\n${text.slice(from, from + size)}`
  let size = fit(maximum, render)
  if (size && /[\uD800-\uDBFF]/.test(text[from + size - 1])) size--
  if ((!size && maximum > 0) || count(render(size)) > pageBudget) throw new Error('Недостаточно места для страницы recall; сначала освободи контекст')
  return render(size)
}
