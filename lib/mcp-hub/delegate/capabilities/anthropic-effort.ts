import { createHash } from 'node:crypto'
import type { CompleteOptions } from '../llm-client'
import type { ChatMessage } from '../../protocol'
import type { LLMProvider } from '../types'
import type { ReasoningState } from './types'
import { nativeClaude } from './model-policy'
import { capabilityKey } from './learned-store'
import type { EffortMessage } from "../../protocol"
export type { EffortMessage } from "../../protocol"

const levels = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const fields = ['thinking', 'output_config'] as const
const preparations = new WeakMap<object, Pick<ReasoningState, 'anthropicInitialConfig' | 'anthropicEffortChange' | 'anthropicEffortModel' | 'anthropicEffortEpoch'>>()

export function supportsMessageEffort(provider: LLMProvider): boolean {
  return nativeClaude(provider) && /^claude-(?:(?:fable|mythos)-5[.-]1|opus-5(?:[.-]5)?|(?:sonnet|haiku)-5[.-]5)(?:$|-\d{8}$)/i.test(provider.model)
}
export function isEffortMessage(message: ChatMessage): message is ChatMessage & EffortMessage {
  return message.role === 'system' && message.content === '' && message.meta?.kind === 'effort' && levels.has(message.meta.effort) && !message.toolCalls?.length && !message.images?.length && !message.reasoningState && !message.toolName && !message.toolCallId
}
export const effortWireMessage = (effort: string) => ({ role: 'system' as const, content: [], output_config: { effort } })
export function messageEffortEpoch(messages: ChatMessage[]): string {
  const boundary = messages.findLast(message => message.economySummary || message.reasoningState?.anthropicCompaction?.length)
  return boundary ? createHash('sha256').update(JSON.stringify([boundary.economySource, boundary.content, boundary.reasoningState?.anthropicCompaction])).digest('hex') : 'root'
}
export function savedEffortChange(message: ChatMessage, provider: LLMProvider, epoch?: string): EffortMessage | undefined {
  const state = message.reasoningState
  return state?.anthropicEffortChange && state.anthropicEffortModel === capabilityKey(provider) && (epoch === undefined || state.anthropicEffortEpoch === epoch) ? state.anthropicEffortChange : undefined
}
export function latestMessageEffort(messages: ChatMessage[], provider: LLMProvider): string | undefined {
  let effort: string | undefined
  for (const message of messages) {
    const change = isEffortMessage(message) ? message : savedEffortChange(message, provider)
    if (change) effort = change.meta.effort
  }
  return effort
}
export function prepareMessageEffort(body: Record<string, unknown>, provider: LLMProvider, opts: CompleteOptions): void {
  if (!supportsMessageEffort(provider)) return
  const key = capabilityKey(provider)
  const epoch = messageEffortEpoch(opts.messages)
  const saved = opts.messages.find(message => message.reasoningState?.anthropicEffortModel === key && message.reasoningState.anthropicEffortEpoch === epoch && message.reasoningState.anthropicInitialConfig)?.reasoningState?.anthropicInitialConfig
  const defaultEffort = /^claude-(?:opus|haiku)-5[.-]5/.test(provider.model) ? 'medium' : 'high'
  const requested = (body.output_config as { effort?: string } | undefined)?.effort ?? defaultEffort
  let initial = structuredClone(saved ?? Object.fromEntries(fields.filter(field => body[field] !== undefined).map(field => [field, body[field]])))
  const previous = latestMessageEffort(opts.messages, provider) ?? (initial.output_config as { effort?: string } | undefined)?.effort ?? defaultEffort
  let change: EffortMessage | undefined
  if (opts.compaction) {
    const effort = opts.reasoningEffort === undefined ? previous : requested
    initial = { ...initial, output_config: { ...((initial.output_config as object) ?? {}), effort } }
    if (Array.isArray(body.messages)) body.messages = body.messages.filter(message => message.role !== 'system' || !message.output_config)
  } else if (saved && requested !== previous && levels.has(requested)) {
    change = { role: 'system', content: '', meta: { kind: 'effort', effort: requested } }
    if (Array.isArray(body.messages)) body.messages.push(effortWireMessage(requested))
  }
  if (!saved && epoch !== 'root' && Array.isArray(body.messages)) body.messages = body.messages.filter(message => message.role !== 'system' || !message.output_config)
  for (const field of fields) delete body[field]
  Object.assign(body, structuredClone(initial))
  preparations.set(body, { anthropicInitialConfig: initial, anthropicEffortModel: key, anthropicEffortEpoch: epoch, ...(change ? { anthropicEffortChange: change } : {}) })
}
export function messageEffortState(body: object): Partial<ReasoningState> {
  return structuredClone(preparations.get(body) ?? {})
}
export function withoutEffortChanges(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter(message => !isEffortMessage(message)).map(message => {
    if (!message.reasoningState?.anthropicEffortChange && !message.reasoningState?.anthropicInitialConfig) return message
    const state = { ...message.reasoningState }
    delete state.anthropicEffortChange
    delete state.anthropicInitialConfig
    delete state.anthropicEffortModel
    delete state.anthropicEffortEpoch
    return { ...message, reasoningState: state }
  })
}
