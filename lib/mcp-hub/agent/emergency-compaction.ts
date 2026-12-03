import type { ChatMessage } from '../protocol'
import { completeHistoryRange } from '../context-history'
import { messagesTokens } from './token-economy'
import { compactPhysically, structuralDigest } from './physical-compaction'
import { protectedContext } from './protected-context'

/**
 * Цель аварийного сжатия: не выше ни политики R, ни физического `inputLimit`
 * (после калибровки он может оказаться ниже R). Каждый следующий проход вдвое глубже.
 * `pass` — сколько аварийных сжатий уже выполнено на этом ходу.
 */
export function emergencyTarget(policyR: number, physicalLimit: number, pass = 0): number {
  return Math.max(1, Math.floor(Math.min(policyR, physicalLimit) / (Math.max(0, pass) + 1)))
}
export function canEmergencyCompact(state: { count: number; tokensAfter: number }, tokens: number, limit: number): boolean {
  return state.count < 2 && tokens > limit && (state.count === 0 || tokens > state.tokensAfter)
}

/**
 * ТЗ-АРХ-1 (A-04, §3.5 инвариант 4): аварийное сжатие БЕЗ сдвига координат.
 *
 * Три инварианта переписанной версии:
 *  1. `archive` прокидывается в `compactPhysically` — сообщения, вытесненные
 *     прунингом ступени 1, тоже попадают в архив (раньше терялись молча).
 *  2. Защита — по ИДЕНТИЧНОСТИ объектов (`Set<ChatMessage>`), а не по числовым
 *     индексам: замена одного сегмента не искажает границы остальных.
 *  3. Незащищённые сегменты сжимаются С КОНЦА К НАЧАЛУ: сегмент [start, end)
 *     заменяется сводкой, а все НЕ обработанные сегменты лежат СТРОГО слева от
 *     `start` — их индексы от замены справа не сдвигаются (раньше `start = end`
 *     продолжал итерацию по координатам уже смутировавшего массива).
 */
export function emergencyCompaction(messages: ChatMessage[], _currentUser?: ChatMessage, inputLimit = Math.floor(messagesTokens(messages) * .6), count = messagesTokens, archive?: (message: ChatMessage) => void): ChatMessage[] | null {
  const reduced = compactPhysically(messages, { limit: inputLimit, count, archive }).messages
  if (count(reduced) <= inputLimit) return reduced
  const protectedObjs = new Set([...protectedContext(reduced, inputLimit)].map(index => reduced[index]).filter(Boolean))
  let candidate = reduced.slice()
  let end = candidate.length
  while (end > 0) {
    // Граница текущего незащищённого блока: [start, end).
    let start = end
    while (start > 0 && !protectedObjs.has(candidate[start - 1])) start--
    if (start < end && completeHistoryRange(candidate, start, end)) {
      const middle = candidate.slice(start, end)
      const source = (items: ChatMessage[]): ChatMessage[] => items.flatMap(message => message.economySummary && message.economyOriginals ? source(message.economyOriginals) : [message])
      const originals = source(middle)
      const required = originals.filter(message => message.role === 'user' && !message.toolName && !message.economySummary)
      const evidence = originals.filter(message => !required.includes(message))
      const build = (details: ChatMessage[]): ChatMessage => ({ role: 'user', content: '[СЖАТАЯ ИСТОРИЯ — структурная выжимка]\n' + structuralDigest([...required, ...details]) + '\n[Полные исходники и опущенные подробности: recall по id этой сводки.]', economySummary: 'emergency-summary', economyOriginals: middle, economyEmergency: true })
      const replace = (summary: ChatMessage) => [...candidate.slice(0, start), summary, ...candidate.slice(end)]
      let summary = build(evidence)
      if (count(replace(summary)) > inputLimit) {
        const selected: ChatMessage[] = []
        for (let index = evidence.length - 1; index >= 0; index--) {
          const attempt = build([evidence[index], ...selected])
          if (count(replace(attempt)) <= inputLimit) selected.unshift(evidence[index])
        }
        summary = build(selected)
      }
      const next = replace(summary)
      if (count(next) < count(candidate)) {
        candidate = next
        for (const message of originals) archive?.(message)
        // После замены [start,end) сводкой следующий блок заканчивается на `start`.
        end = start
        continue
      }
    }
    // Блок не сжимается: сдвигаем правую границу к началу защищённого сообщения.
    end = start > 0 ? start - 1 : 0
  }
  return count(candidate) < count(messages) ? candidate : null
}
