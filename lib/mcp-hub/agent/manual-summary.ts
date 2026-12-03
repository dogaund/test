import type { ChatMessage } from '../protocol'
import { generateHistorySummary, splitSummarySources, markPreviousSummary, type HistorySummary, type HistorySummaryOptions, type SummaryResponse } from '../history-summary'
import type { TokenEconomySettings } from './token-economy-settings'
import type { ManualCompaction } from './token-economy-store'
import { sourceId, summaryEligible } from './summary-selection'

export function planManualSummary(opts: {
  messages: ChatMessage[]
  saved: ManualCompaction | null
  scope: string
  historyRevision: string
  profile: TokenEconomySettings
  pins: string[]
}) {
  const saved = opts.saved?.scope === opts.scope ? opts.saved : null
  const present = new Set(opts.messages.filter(message => message.economyManual && message.economySummary).map(message => message.economySummary))
  const previous = saved?.summaries.filter(summary => present.has(summary.id)) ?? []
  const allowed = summaryEligible(opts.messages, opts.profile, opts.pins, true)
  const sources = opts.messages.filter((_, index) => allowed[index])
  const previousMessages: ChatMessage[] = previous.map(summary => ({ role: 'user', content: markPreviousSummary(summary.content) }))
  const current = previous.length > 0 && previous.length === saved?.summaries.length &&
    (saved.historyRevision === opts.historyRevision || !saved.historyRevision && !sources.length)
  return {
    current, sources, previousMessages,
    sourceIds: [...new Set([...previous.flatMap(summary => summary.sourceIds), ...sources.map(sourceId)])],
    previousSourceTokens: previous.reduce((sum, summary) => sum + summary.sourceTokens, 0),
  }
}

/** Produce one candidate; callers persist it only after every chunk succeeds. */
export async function generateCumulativeSummary<T extends SummaryResponse>(opts: HistorySummaryOptions<T> & { previous: ChatMessage[] }): Promise<{ summary: HistorySummary; response: T }> {
  if (!opts.messages.length) throw new Error('Нет новой завершённой истории для обновления сводки')
  let pending = [...opts.messages]
  let carry: ChatMessage | undefined = opts.previous.length ? { role: 'user', content: opts.previous.map(message => message.content).join('\n\n') } : undefined
  let result: { summary: HistorySummary; response: T } | undefined
  const window = opts.contextTokens
  if (!window || !Number.isFinite(window) || window<=0) throw new Error('Неизвестно окно модели сводки: настройте capabilities')
  while (pending.length) {
    opts.signal.throwIfAborted()
    // Reserve the complete summary before splitting new sources; never summarize it alone.
    const chunks = splitSummarySources(pending, window, carry ? [carry] : [], opts.modelOutputLimit ?? 0)
    const chunk = chunks.shift()!
    const input = carry ? [carry, ...chunk] : chunk
    pending = chunks.flat()
    result = await generateHistorySummary({ ...opts, messages: input, validate: summary => {
      if (pending.length && summary.content.length >= input.reduce((sum,message) => sum + message.content.length + JSON.stringify(message.toolCalls ?? []).length,0)) throw new Error('Промежуточная сводка не уменьшает контекст')
      if (!pending.length) opts.validate?.(summary)
    } })
    carry = { role: 'user', content: markPreviousSummary(result.summary.content) }
  }
  opts.signal.throwIfAborted()
  if (opts.valid && !opts.valid()) throw new Error('Настройки или история изменились')
  return result!
}
