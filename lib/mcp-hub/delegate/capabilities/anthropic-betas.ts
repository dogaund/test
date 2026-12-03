export const BETA = {
  threshold: 'compact-2026-01-12',
  onDemand: 'compact-2026-09-04',
  contextEditing: 'context-management-2025-06-27',
  blockBinding: 'thinking-binding-controls-2026-08-01',
  messageEffort: 'mid-conversation-output-config-2026-07-01',
} as const
const KNOWN = new Set<string>(Object.values(BETA))

type Edit = { type?: unknown }
export const contextEdits = (body: Record<string, unknown>): Edit[] => {
  const cm = body.context_management as { edits?: unknown } | undefined
  return Array.isArray(cm?.edits) ? cm!.edits as Edit[] : []
}

/** Набор beta-флагов строится ТОЛЬКО по содержимому тела + флагу on-demand запроса. */
export function anthropicBetas(body: Record<string, unknown>, opts: { onDemand: boolean; base?: string }): string[] {
  const out = new Set<string>()
  for (const flag of (opts.base ?? '').split(',').map(s => s.trim()).filter(Boolean)) if (!KNOWN.has(flag)) out.add(flag)
  const types = contextEdits(body).map(edit => String(edit.type ?? ''))
  const threshold = types.includes('compact_20260112')
  if (threshold && opts.onDemand) throw new Error('Нельзя смешивать compact_20260112 и on-demand compaction в одном запросе')
  if (Array.isArray(body.messages) && body.messages.some(message => message.role === 'system' && message.output_config)) out.add(BETA.messageEffort)
  if (threshold) out.add(BETA.threshold)
  if (opts.onDemand) out.add(BETA.onDemand)
  if (types.some(type => type.startsWith('clear_'))) out.add(BETA.contextEditing)
  if ((body.thinking as Record<string, unknown> | undefined)?.block_binding) out.add(BETA.blockBinding)
  return [...out]
}

type AnthropicMessage = { role?: unknown; content?: unknown }

/** Блок compaction считается сводкой только с непустым content: при content:null API его игнорирует и ничего не сжато. */
export function hasCompactionSummary(block: Record<string, unknown>): boolean {
  return typeof block.content === 'string' && block.content.length > 0
}

/** Threshold-сжатие в потоке: content_block_start несёт пустой блок, полная сводка приходит одним compaction_delta. */
export function mergeCompactionDelta(block: Record<string, unknown>, delta: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(delta)) if (field !== 'type') block[field] = structuredClone(value)
}

/** Оставляет только последний on-demand блок compaction и ставит его первым; всё, что было до него, отбрасывает. */
export function enforceOnDemandInvariants<T extends AnthropicMessage>(messages: T[]): { messages: Array<T | AnthropicMessage>; repaired: boolean } {
  const positions: Array<readonly [number, number]> = []
  messages.forEach((message, mi) => {
    if (!Array.isArray(message.content)) return
    message.content.forEach((block, bi) => { if ((block as { type?: string } | null)?.type === 'compaction') positions.push([mi, bi]) })
  })
  if (!positions.length) return { messages, repaired: false }
  const [mi, bi] = positions[positions.length - 1]
  const head = messages[mi], content = head.content as unknown[]
  const rest = content.slice(bi + 1)
  // Синтезированное сообщение с блоком compaction — AnthropicMessage, а не T вызывающего.
  const compactionMessage: AnthropicMessage = { role: 'assistant', content: [content[bi]] }
  const out: Array<T | AnthropicMessage> = [compactionMessage, ...(rest.length ? [{ ...head, content: rest }] : []), ...messages.slice(mi + 1)]
  return { messages: out, repaired: positions.length > 1 || mi > 0 || bi > 0 }
}

/** Запрос compaction нельзя отправлять, если история заканчивается tool_use без tool_result (API вернёт 400). */
export function endsWithPendingToolUse(messages: Array<{ role: string; toolCalls?: unknown[] }>): boolean {
  const last = messages.findLast(message => message.role !== 'system')
  return last?.role === 'assistant' && !!last.toolCalls?.length
}

/** error.details.error_code из тела ошибки Anthropic. */
export function compactionErrorCode(body: unknown): string | undefined {
  const details = (body as { error?: { details?: { error_code?: unknown } } } | null)?.error?.details
  return typeof details?.error_code === 'string' ? details.error_code : undefined
}

/** Удаляет output_config.task_budget.remaining (запрещён при compaction). */
export function stripTaskBudgetRemaining(body: Record<string, unknown>): boolean {
  const budget = (body.output_config as { task_budget?: Record<string, unknown> } | undefined)?.task_budget
  if (!budget || !('remaining' in budget)) return false
  delete budget.remaining
  return true
}
