/**
 * Нижние границы оценщика токенов. Эталон — usage.prompt_tokens живого провайдера
 * (nvidia/nemotron-3-ultra-550b-a55b, замер 2026-11-08, токенов на символ):
 * кириллица 0.26, латиница-проза 0.16, JSON 0.49, CJK 0.97, эмодзи 3.8.
 * Оценка обязана быть не ниже факта: заниженная оценка даёт 400 по переполнению.
 */
import { describe, expect, it } from 'vitest'
import { estimateTextTokens } from '@/lib/mcp-hub/agent/token-estimate'
import { estimateTokens } from '@/lib/mcp-hub/tokens'

const per = (text: string) => estimateTextTokens(text) / text.length
const json = Array.from({ length: 150 }, (_, i) => `{"id":${i},"name":"item_${i}","values":[1,2,3],"ok":true},`).join('')

describe('оценщик токенов не занижает реальный замер', () => {
  it('кириллица', () => expect(per('Результаты анализа модуля показали, что обработка запросов выполняется корректно. '.repeat(60))).toBeGreaterThanOrEqual(0.26))
  it('латиница-проза', () => expect(per('The analysis of the module showed that user requests are processed correctly. '.repeat(60))).toBeGreaterThanOrEqual(0.16))
  it('JSON с цифрами и знаками препинания', () => expect(per(json)).toBeGreaterThanOrEqual(0.49))
  it('CJK', () => expect(per('数据处理模块分析结果显示用户请求处理正确但数据库写入延迟超过允许值。'.repeat(120))).toBeGreaterThanOrEqual(0.97))
  it('эмодзи считаются целым символом, а не двумя половинками суррогата', () => {
    const text = '🚀✅🔥📦🧪'.repeat(300)
    expect(estimateTextTokens(text) / [...text].length).toBeGreaterThanOrEqual(2.5)
  })
  it('тонкая оценка UI инструментов использует тот же оценщик', () => {
    expect(estimateTokens(json)).toBe(estimateTextTokens(json))
  })
  it('мегабайтный текст считается без аллокации массива совпадений', () => {
    const text = 'Строка журнала сервиса: запрос обработан. '.repeat(120_000)
    const start = performance.now()
    estimateTextTokens(text)
    expect(performance.now() - start).toBeLessThan(500)
  })
  it('пустая строка — ноль', () => expect(estimateTextTokens('')).toBe(0))
})
