import type { LLMProvider } from '../types'

export function openAIModelVersion(model: string): { major: number; minor: number } | undefined {
  const match = /(?:^|\/)gpt-(\d+)(?:\.(\d+))?(?:-|$)/i.exec(model)
  return match ? { major: Number(match[1]), minor: Number(match[2] ?? 0) } : undefined
}
// Расширенное хранение кэша (prompt_cache_retention) по документации OpenAI есть только у этих моделей; mini/nano и прочие его не принимают.
const EXTENDED_CACHE_RETENTION = /^(?:gpt-5\.5(?:-pro)?|gpt-5\.4|gpt-5\.2|gpt-5\.1(?:-codex(?:-max|-mini)?|-chat-latest)?|gpt-5(?:-codex)?|gpt-4\.1)(?:-\d{4}-\d{2}-\d{2})?$/
export function extendedCacheRetention(model: string): boolean {
  return EXTENDED_CACHE_RETENTION.test(model)
}
export function paidOpenAICache(provider: LLMProvider): boolean {
  if (new URL(provider.baseUrl).hostname !== 'api.openai.com' && provider.accountAuth !== 'chatgpt') return false
  const version = openAIModelVersion(provider.model)
  return !!version && (version.major > 5 || version.major === 5 && version.minor >= 6)
}
export function adaptiveClaude(model: string): boolean {
  const match = /claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d+))?/i.exec(model)
  return !!match && (Number(match[1]) > 4 || Number(match[1]) === 4 && Number(match[2] ?? 0) >= 6)
}
export function nativeClaude(provider: LLMProvider): boolean {
  return provider.protocol === 'anthropic' && new URL(provider.baseUrl).hostname === 'api.anthropic.com'
}
