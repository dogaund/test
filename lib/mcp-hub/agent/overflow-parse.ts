/**
 * Разбор текста ошибки переполнения контекста: сколько токенов было отправлено
 * (`actual`) и какое окно назвал провайдер (`window`).
 *
 * Известные формулировки:
 * - Anthropic: «prompt is too long: 200001 tokens > 200000 maximum»;
 * - vLLM: «maximum context length is 4096 tokens. However, you requested 5000 tokens (…)»;
 * - OpenAI и NVIDIA: «maximum context length is 1048576 tokens. However, your messages resulted in 1100022 tokens».
 * Числа бывают с запятыми, пробелами и неразрывными пробелами в качестве разделителей тысяч.
 */
export interface OverflowNumbers { actual?: number; window?: number }

const NUMBER = String.raw`(\d{1,3}(?:[,\u00a0\u202f ]\d{3})+|\d+)`
const ANTHROPIC = new RegExp(String.raw`prompt is too long:\s*${NUMBER}\s*tokens?\s*>\s*${NUMBER}`, 'i')
const WINDOW_FIRST = new RegExp(String.raw`maximum context (?:length|window|size)(?:\s+is|\s+of)?\s*\(?${NUMBER}[\s\S]*?(?:requested|resulted in)\s*${NUMBER}`, 'i')
const WINDOW_ONLY = new RegExp(String.raw`maximum context (?:length|window|size)(?:\s+is|\s+of)?\s*\(?${NUMBER}`, 'i')

const parseTokenCount = (value: string): number => Number(value.replace(/\D/g, ''))

export function parseOverflowError(text: string): OverflowNumbers {
  const anthropic = ANTHROPIC.exec(text)
  if (anthropic) return { actual: parseTokenCount(anthropic[1]), window: parseTokenCount(anthropic[2]) }
  const both = WINDOW_FIRST.exec(text)
  if (both) return { window: parseTokenCount(both[1]), actual: parseTokenCount(both[2]) }
  const window = WINDOW_ONLY.exec(text)
  return window ? { window: parseTokenCount(window[1]) } : {}
}
