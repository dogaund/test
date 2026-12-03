import type { CapabilityProfile, ReasoningState, ThinkingBlock } from "./types"
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}
export function captureReasoning(value: unknown): ReasoningState | undefined {
  const raw = object(value), state: ReasoningState = {}
  if (Array.isArray(raw.content)) {
    const blocks: ThinkingBlock[] = []
    for (const item of raw.content) {
      const block = object(item)
      if (block.type === "thinking" && typeof block.thinking === "string" && typeof block.signature === "string") blocks.push({ type: "thinking", thinking: block.thinking, signature: block.signature })
      if (block.type === "redacted_thinking" && typeof block.data === "string") blocks.push({ type: "redacted_thinking", data: block.data })
    }
    if (blocks.length) state.thinkingBlocks = blocks
  }
  if (typeof raw.reasoning_content === "string") state.reasoningContent = raw.reasoning_content
  if (Array.isArray(raw.reasoning_details)) state.reasoningDetails = structuredClone(raw.reasoning_details)
  if (Array.isArray(raw.tool_calls)) {
    for (const item of raw.tool_calls) {
      const call = object(item)
      if (typeof call.id !== "string") continue
      const extras = Object.fromEntries(["extra_content", "thought_signature", "thoughtSignature"].filter(key => call[key] !== undefined).map(key => [key, structuredClone(call[key])]))
      const nested = object(call.function)
      const functionExtras = Object.fromEntries(["extra_content", "thought_signature", "thoughtSignature"].filter(key => nested[key] !== undefined).map(key => [key, structuredClone(nested[key])]))
      if (Object.keys(functionExtras).length) extras.function = functionExtras
      if (Object.keys(extras).length) (state.toolCallExtras ??= {})[call.id] = extras
    }
  }
  return Object.keys(state).length ? state : undefined
}
export function attachReasoning(message: Record<string, unknown>, state: ReasoningState | undefined, profile: CapabilityProfile, force = false): Record<string, unknown> {
  if (!state || profile.reasoning.roundTripForbidden === true && !force) return message
  const strategy = profile.reasoning.roundTrip
  const out = { ...message }
  if ((strategy === "anthropic-thinking" || force) && state.thinkingBlocks?.length && Array.isArray(message.content)) out.content = [...structuredClone(state.thinkingBlocks), ...message.content]
  if ((strategy === "openrouter-reasoning-details" || force) && state.reasoningDetails) out.reasoning_details = structuredClone(state.reasoningDetails)
  if ((strategy === "reasoning-content" || force) && (profile.reasoning.roundTripRequiredWithTools === true || force) && state.reasoningContent !== undefined) out.reasoning_content = state.reasoningContent
  if ((strategy === "gemini-thought-signature" || force) && state.toolCallExtras && Array.isArray(message.tool_calls)) out.tool_calls = message.tool_calls.map(item => {
    const call = object(item)
    const extras = structuredClone(state.toolCallExtras?.[String(call.id)] ?? {})
    return { ...call, ...extras, ...(extras.function ? { function: { ...object(call.function), ...object(extras.function) } } : {}) }
  })
  return out
}
export function reasoningMessageFields(completion: { reasoningState?: ReasoningState; thinkingBlocks?: ThinkingBlock[] }): { reasoningState?: ReasoningState; thinkingBlocks?: ThinkingBlock[] } {
  return { ...(completion.reasoningState ? { reasoningState: structuredClone(completion.reasoningState) } : {}), ...(completion.thinkingBlocks ? { thinkingBlocks: structuredClone(completion.thinkingBlocks) } : {}) }
}
export class ReasoningStreamCapture {
  private blocks = new Map<number, Record<string, unknown>>()
  private details = new Map<string, Record<string, unknown>>()
  private toolExtras = new Map<number, Record<string, unknown>>()
  private content = ""
  captureAnthropic(index: number, block: unknown) { const raw = object(block); if (raw.type === "thinking" || raw.type === "redacted_thinking") this.blocks.set(index, structuredClone(raw)) }
  deltaAnthropic(index: number, value: unknown) {
    const delta = object(value), block = this.blocks.get(index)
    if (!block) return
    if (delta.type === "thinking_delta" && typeof delta.thinking === "string") block.thinking = String(block.thinking ?? "") + delta.thinking
    if (delta.type === "signature_delta" && typeof delta.signature === "string") block.signature = String(block.signature ?? "") + delta.signature
  }
  captureOpenAI(value: unknown) {
    const delta = object(value)
    if (typeof delta.reasoning_content === "string") this.content += delta.reasoning_content
    if (Array.isArray(delta.reasoning_details)) for (const [i, item] of delta.reasoning_details.entries()) {
      const raw = object(item), key = String(raw.index ?? raw.id ?? i), previous = this.details.get(key)
      const next: Record<string, unknown> = { ...previous, ...structuredClone(raw) }
      for (const field of ["text", "signature", "data"]) if (previous && typeof previous[field] === "string" && typeof raw[field] === "string") next[field] = previous[field] + raw[field]
      this.details.set(key, next)
    }
    if (Array.isArray(delta.tool_calls)) for (const item of delta.tool_calls) {
      const call = object(item), index = typeof call.index === "number" ? call.index : 0
      const previous = this.toolExtras.get(index) ?? {}
      const next: Record<string, unknown> = { ...previous, ...(typeof call.id === "string" ? { id: call.id } : {}) }
      for (const field of ["extra_content", "thought_signature", "thoughtSignature"]) if (call[field] !== undefined) next[field] = structuredClone(call[field])
      const nested = object(call.function)
      for (const field of ["extra_content", "thought_signature", "thoughtSignature"]) if (nested[field] !== undefined) next.function = { ...object(next.function), [field]: structuredClone(nested[field]) }
      this.toolExtras.set(index, next)
    }
  }
  state(): ReasoningState | undefined {
    return captureReasoning({ content: [...this.blocks.entries()].sort(([a], [b]) => a - b).map(([, b]) => b), reasoning_content: this.content || undefined, reasoning_details: this.details.size ? [...this.details.values()] : undefined, tool_calls: [...this.toolExtras.values()] })
  }
}
