import type { ChatMessage } from './protocol'

/** A cut may not separate any call from its results, including overlapping batches. */
export function alignHistoryCut(messages: ChatMessage[], requested: number): number {
  let cut = Math.max(0, Math.min(messages.length, requested))
  const results = new Map<string, number[]>()
  messages.forEach((m, index) => {
    if (m.role === 'tool' && m.toolCallId) results.set(m.toolCallId, [...(results.get(m.toolCallId) ?? []), index])
  })
  let previous: number
  do {
    previous = cut
    for (let index = 0; index < cut; index++) {
      if (messages[index].toolCalls?.some(call => !results.has(call.id) || results.get(call.id)!.some(result => result >= cut))) cut = index
    }
  } while (cut !== previous)
  return cut
}

export function completeHistoryRange(messages: ChatMessage[], start: number, end: number): boolean {
  const calls = new Set(messages.slice(start, end).flatMap(m => m.toolCalls?.map(call => call.id) ?? []))
  const results = new Set(messages.slice(start, end).filter(m => m.role === 'tool').map(m => m.toolCallId))
  return [...calls].every(id => results.has(id)) && [...results].every(id => typeof id === 'string' && calls.has(id))
}
