import { blockTokens, type RequestBlock } from './request-preview'

export interface RequestMetricGroup {
  label: string
  tokens: number
  enabled: number
  total: number
}

export interface RequestMetrics {
  inputTokens: number
  contextTokens?: number
  maxOutputTokens?: number
  source?: "preview" | "live"
  breakdown?: RequestMetricGroup[]
}

/**
 * ТЗ(13) H0: состав запроса по частям — сколько токенов приходится на системный
 * промпт, схемы инструментов, историю, результаты инструментов и текущее
 * сообщение задачи. Оценка на тех же блоках, что и редактор запроса
 * (estimateTextTokens), поэтому суммы могут отличаться от отчёта провайдера;
 * для долей и сравнения конфигураций этого достаточно.
 */
export interface RequestComposition {
  requests: number
  systemTokens: number
  toolSchemaTokens: number
  toolCount: number
  historyTokens: number
  toolResultTokens: number
  taskTokens: number
  imageTokens: number
}

export const emptyRequestComposition = (): RequestComposition => ({ requests: 0, systemTokens: 0, toolSchemaTokens: 0, toolCount: 0, historyTokens: 0, toolResultTokens: 0, taskTokens: 0, imageTokens: 0 })

/** Состав одного запроса по блокам редактора запроса (роль/тип блока). */
export function requestCompositionFromBlocks(blocks: RequestBlock[]): RequestComposition {
  const composition = emptyRequestComposition()
  composition.requests = 1
  let lastUserMessage = -1
  for (const block of blocks) if (block.role === 'user') lastUserMessage = Math.max(lastUserMessage, block.message ?? -1)
  for (const block of blocks) {
    const tokens = blockTokens(block)
    if (block.kind === 'tool') { composition.toolSchemaTokens += tokens; composition.toolCount++; continue }
    if (block.kind === 'image') { composition.imageTokens += tokens; continue }
    if (block.kind === 'protocol') { composition.historyTokens += tokens; continue }
    if (block.role === 'system') { composition.systemTokens += tokens; continue }
    if (block.role === 'tool') { composition.toolResultTokens += tokens; continue }
    if (block.role === 'user' && block.message === lastUserMessage) { composition.taskTokens += tokens; continue }
    composition.historyTokens += tokens
  }
  return composition
}

/** Same enabled blocks and token estimator as the editor; no negative draft correction. */
export function measureRequestBlocks(blocks: RequestBlock[]): Pick<RequestMetrics, 'inputTokens' | 'breakdown'> {
  const groups = new Map<string, RequestMetricGroup>()
  let inputTokens = 0
  for (const block of blocks) {
    const label = block.group === 'Инструкции' ? 'Системный промпт' : block.group
    const group = groups.get(label) ?? {label, tokens:0, enabled:0, total:0}
    const tokens = blockTokens(block)
    group.tokens += tokens
    group.total++
    group.enabled += Number(block.enabled)
    inputTokens += tokens
    groups.set(label, group)
  }
  return {inputTokens, breakdown:[...groups.values()]}
}

/** Remaining input capacity after reserving the model's response budget. */
export function contextBudget(metrics: RequestMetrics) {
  const capacity = metrics.contextTokens
  if (capacity === undefined || !Number.isFinite(capacity) || capacity <= 0) return null
  const input = Math.max(0, metrics.inputTokens)
  const output = Math.max(0, metrics.maxOutputTokens ?? 0)
  const available = capacity - input - output
  const remaining = Math.max(0, available)
  return { capacity, input, output, remaining, overLimit: available < 0, inputPercent: Math.max(0, Math.min(100, input / capacity * 100)), percent: Math.max(0, Math.min(100, remaining / capacity * 100)) }
}
