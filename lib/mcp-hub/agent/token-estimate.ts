/**
 * Оценка токенов текста по классам символов. Замеры на живом провайдере
 * (usage.prompt_tokens) показали, что «len/4» и даже «ASCII/4 + non-ASCII/2.5»
 * опасно занижают нелатиницу и структурированный текст:
 *   латиница-проза ~4-6 симв/ток, кириллица ~2.5-4, JSON/код ~2 (много знаков
 *   препинания и цифр), CJK ~1 симв/ток, эмодзи 2-4 токена на символ.
 * Оценка намеренно консервативна (лучше переоценить окно, чем получить 400):
 * ошибка в сторону завышения лишь чуть раньше запускает сжатие.
 *
 * Считаем посимвольным циклом без промежуточных массивов: на мегабайтных
 * историях регулярка с match(/g/) выделяла массив из миллионов элементов.
 */

/** Токенов на один символ каждого класса. */
/** Живой замер (nemotron, 20000 симв. латиницы): 0.147 ток/симв; 0.19 даёт запас ~1.3x вместо 1.74x. */
const LETTER_ASCII = 0.19
const DIGIT_OR_PUNCT_ASCII = 0.7
/**
 * c16 (аудит c15, P2-10): JSON-текст (схемы инструментов) токенизируется
 * «пачками» — `":",` `/"name"` идут одним-двумя токенами на несколько
 * символов. Замеры o200k/cl100k на JSON-схемах дают ~0.28–0.32 ток/симв,
 * а не 0.7: обычный коэффициент пунктуации завышал оценку схем в 2–2.4×
 * (ложные отказы ротации на Groq 6–12k до первого ответа провайдера).
 */
const JSON_DIGIT_OR_PUNCT = 0.3
const CYRILLIC_OR_ALPHABETIC = 0.4
const CJK = 1
/** Эмодзи и прочие символы вне BMP: считаем на пару суррогатов целиком. */
const ASTRAL = 4.5
/** Прочие символы BMP (символы, стрелки, рамки и т.п.). */
const OTHER_BMP = 2

function tokensForCodeUnit(code: number): number {
  if (code < 0x80) {
    if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) return LETTER_ASCII
    if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) return LETTER_ASCII
    return DIGIT_OR_PUNCT_ASCII
  }
  if (code >= 0xd800 && code <= 0xdbff) return ASTRAL
  if (code >= 0xdc00 && code <= 0xdfff) return 0
  if (code <= 0x024f) return CYRILLIC_OR_ALPHABETIC
  if (code <= 0x052f) return CYRILLIC_OR_ALPHABETIC
  if (code >= 0x0530 && code <= 0x1fff) return code >= 0x0e00 && code <= 0x0fff ? CJK : CYRILLIC_OR_ALPHABETIC
  if (code >= 0x3000 && code <= 0x9fff) return CJK
  if (code >= 0xac00 && code <= 0xd7af) return CJK
  if (code >= 0xf900 && code <= 0xfaff) return CJK
  if (code >= 0xff00 && code <= 0xffef) return CJK
  return OTHER_BMP
}

/** Оценка токенов одной строки. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let total = 0
  for (let index = 0; index < text.length; index++) total += tokensForCodeUnit(text.charCodeAt(index))
  return Math.ceil(total)
}

/**
 * c16 (аудит c15, P2-10): оценка JSON-текста (схемы инструментов,
 * JSON.stringify(tools)) с коэффициентом пунктуации/цифр 0.3 вместо 0.7 —
 * BPE-токенизаторы склеивают знаки препинания с кавычками и именами полей.
 * Буквы/кириллица — как в обычном тексте.
 */
export function estimateJsonTokens(text: string): number {
  if (!text) return 0
  let total = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x80 && code !== 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09
      && !((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a))) {
      total += JSON_DIGIT_OR_PUNCT
      continue
    }
    total += tokensForCodeUnit(code)
  }
  return Math.ceil(total)
}

export function prefixWithinTokens(text:string,tokens:number):string {
  let low=0,high=text.length
  while(low<high){const mid=Math.ceil((low+high)/2);if(estimateTextTokens(text.slice(0,mid))<=tokens)low=mid;else high=mid-1}
  if(low<text.length && /[\uD800-\uDBFF]/.test(text[low-1]??''))low--
  return text.slice(0,low)
}
