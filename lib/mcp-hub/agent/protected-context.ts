import type { ChatMessage } from '../protocol'
import { estimatedMessageTokens } from './context-budget'
export function protectedContext(messages: ChatMessage[], target?: number): Set<number> {
  const protectedIndices = new Set<number>()
  // c16 (аудит c15, P0-2): синтетические user-сообщения хаба (PERSIST_KICK и
  // эфемерные служебные уведомления) — НЕ исходное задание: защищается
  // настоящее сообщение пользователя, а пинок честно отдаётся компакции.
  const currentUser = messages.findLastIndex(message => message.role === 'user' && !message.toolName && !message.economySummary && !message.economyAutoKick)
  const total = target ?? messages.reduce((sum, message) => sum + estimatedMessageTokens(message), 0)
  const tailBudget = Math.min(.6 * total, 60000, Math.max(8000, .25 * total)), userBudget = Math.min(20000, Math.max(2000, .1 * total))
  const results = new Map<string, number[]>()
  messages.forEach((message, index) => {
    if (message.role === 'tool' && message.toolName?.startsWith('notes__')) protectedIndices.add(index)
    if (message.role === 'tool' && message.toolCallId) results.set(message.toolCallId, [...(results.get(message.toolCallId) ?? []), index])
    if (message.role === 'system' || message.economyPinned || message.economyOpaque || message.economyServerCompacted || message.reasoningState?.anthropicCompaction?.length || message.reasoningState?.responsesReasoning?.some(item => item.type === 'compaction')) protectedIndices.add(index)
  })
  let tail = 0, users = 0, inTail = true
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index], tokens = estimatedMessageTokens(message)
    if(index===currentUser)protectedIndices.add(index)
    if(index<currentUser || tail+tokens>tailBudget)inTail=false
    if(inTail) { protectedIndices.add(index); tail += tokens }
    if (message.role === 'user' && !message.toolName && !message.economySummary && !message.economyAutoKick && users + tokens <= userBudget) { protectedIndices.add(index); users += tokens }
  }
  const batches = messages.flatMap((message, index) => message.toolCalls?.length ? [index] : [])
  for (const index of batches.filter(index=>index>=currentUser).slice(-3)) protectedIndices.add(index)
  for (const index of batches) {
    const message = messages[index]
    const members = [index, ...message.toolCalls!.flatMap(call => results.get(call.id) ?? [])]
    if (members.some(member => protectedIndices.has(member)) || message.toolCalls!.some(call => !results.has(call.id))) for (const member of members) protectedIndices.add(member)
  }
  const lastAssistant = messages.findLastIndex(message => message.role === 'assistant')
  if (lastAssistant >= currentUser && lastAssistant >= 0) protectedIndices.add(lastAssistant)
  return protectedIndices
}
export function protectedToolUses(messages: ChatMessage[]): number {
  const indices = protectedContext(messages)
  return Math.max(3, messages.reduce((sum, message, index) => sum + (indices.has(index) ? message.toolCalls?.length ?? 0 : 0), 0))
}
