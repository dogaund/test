import { parseOverflowError } from './overflow-parse'
export interface ContextFailure { kind: 'window' | 'request-bytes' | 'rate-limit' | 'other'; inputTokens?: number; windowTokens?: number; requestLimit?: number }
export function contextFailure(error: unknown): ContextFailure {
  const object = error && typeof error === 'object' ? error as Record<string, unknown> : {}
  const nested = object.error && typeof object.error === 'object' ? object.error as Record<string, unknown> : {}
  const text = typeof error === 'string' ? error : [object.message, object.body, nested.message, nested.code, object.code, object.type, nested.type].filter(Boolean).join(' ')
  const status = Number(object.status ?? /HTTP\s+(\d+)/i.exec(text)?.[1])
  const code = String(nested.code ?? object.code ?? nested.type ?? object.type ?? '')
  if (/context_length_exceeded|context_window_exceeded|prompt is too long|input (?:is too long|exceeds[^\n]*context window)|maximum context (?:length|window|size)|context[ _-]window|input token count[^\n]*exceeds[^\n]*maximum/i.test(code + ' ' + text)) return { kind: 'window', ...numbers(text) }
  if (/\b(?:TPM|ITPM|TPD|RPM)\b|tokens? per (?:minute|day|hour|second)|rate.?limit|quota/i.test(text) || status === 429) {
    const limit = /(?:limit|maximum)\D*(\d[\d,]*)/i.exec(text)
    return { kind: 'rate-limit', ...(limit ? { requestLimit: Number(limit[1].replaceAll(',', '')) } : {}) }
  }
  if (/prompt is too long|input (?:is too long|exceeds.*context window)|context.?length|maximum context|context.?window|input token count[^\n]*exceeds[^\n]*maximum|too (?:many|large|long) (?:input )?tokens|reduce the length|exceeds? the (?:maximum )?(?:context|token)/i.test(text)) return { kind: 'window', ...numbers(text) }
  if (status === 413 || /request_too_large|request too large|payload too large/i.test(code + ' ' + text)) return { kind: 'request-bytes' }
  return { kind: 'other' }
}
function numbers(text: string): Pick<ContextFailure, 'inputTokens' | 'windowTokens'> {
  const parsed = parseOverflowError(text)
  const window = /maximum context (?:length|window)(?:\s+is|\s+of)?\s*\(?(\d[\d,]*)|context (?:window|length) of only (\d[\d,]*)|maximum number of tokens allowed[^\d]*(\d[\d,]*)/i.exec(text)
  const input = /(?:requested|resulted in|input token count[^\d]*)\s*(\d[\d,]*)/i.exec(text)
  const windowTokens = parsed.window ?? (window ? Number((window[1] ?? window[2] ?? window[3]).replaceAll(',', '')) : undefined)
  const inputTokens = parsed.actual ?? (input ? Number(input[1].replaceAll(',', '')) : undefined)
  return { ...(windowTokens !== undefined ? { windowTokens } : {}), ...(inputTokens !== undefined ? { inputTokens } : {}) }
}
export const isContextOverflow = (error: unknown) => ['window', 'request-bytes'].includes(contextFailure(error).kind)
