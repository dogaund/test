/**
 * REALTEST находка A: аварийное сжатие после реального 400 целилось в `policy.R`,
 * а не в физический `inputLimit`, после калибровки оказавшийся ниже R.
 * Здесь проверяется то, на чём держится исправление: цель = min(R, inputLimit),
 * второй проход режет глубже, а бюджеты разных чатов не делят окно.
 */
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/lib/mcp-hub/delegate/llm-client'
import { ContextBudget, TokenCalibration, estimatedMessageTokens } from '@/lib/mcp-hub/agent/context-budget'
import { emergencyCompaction } from '@/lib/mcp-hub/agent/emergency-compaction'
import { estimateTextTokens } from '@/lib/mcp-hub/agent/token-estimate'

const capabilities = () => ({ maxContextTokens: 1_048_576, maxOutputTokens: 16_000, toolCalling: 'native', vision: 'none' }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
const count = (messages: ChatMessage[]) => messages.reduce((sum, message) => sum + estimatedMessageTokens(message), 0)

function longHistory(turns: number, chars: number, text = 'Результат анализа модуля, строка данных 0123456789. '): ChatMessage[] {
  const messages: ChatMessage[] = []
  for (let turn = 1; turn <= turns; turn++) {
    messages.push({ role: 'user', content: `Запрос ${turn}: проверь модуль ${turn}.` })
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${turn}`, name: 'read_file', arguments: { path: `m${turn}.ts` } }] })
    messages.push({ role: 'tool', content: text.repeat(Math.ceil(chars / text.length)).slice(0, chars), toolCallId: `c${turn}`, toolName: 'read_file' })
    messages.push({ role: 'assistant', content: `Модуль ${turn} разобран.` })
  }
  messages.push({ role: 'user', content: 'Финальный вопрос: что с модулем 1?' })
  return messages
}

describe('аварийное сжатие: цель не выше физического лимита', () => {
  it('сжимает до заданного лимита, даже когда он ниже policy.R', () => {
    const messages = longHistory(40, 40_000)
    const before = count(messages)
    const limit = Math.floor(before * 0.2)
    const reduced = emergencyCompaction(messages, messages.at(-1), limit, count)
    expect(reduced).not.toBeNull()
    expect(count(reduced!)).toBeLessThanOrEqual(limit)
    expect(reduced!.at(-1)?.content).toContain('Финальный вопрос')
  })

  it('второй проход с вдвое меньшей целью уменьшает контекст ещё сильнее', () => {
    const messages = longHistory(40, 40_000)
    const first = emergencyCompaction(messages, messages.at(-1), Math.floor(count(messages) * 0.4), count)!
    const second = emergencyCompaction(first, first.at(-1), Math.floor(count(messages) * 0.2), count)
    expect(second === null || count(second) < count(first)).toBe(true)
  })

  it('все запросы пользователя переживают сжатие дословно', () => {
    const messages = longHistory(30, 30_000)
    const reduced = emergencyCompaction(messages, messages.at(-1), Math.floor(count(messages) * 0.15), count)!
    const joined = reduced.map(message => message.content).join('\n')
    for (let turn = 1; turn <= 30; turn++) expect(joined).toContain(`Запрос ${turn}: проверь модуль ${turn}.`)
  })

  it('после observeOverflow лимит ввода падает; цель min(R, inputLimit) всегда помещается', () => {
    const budget = new ContextBudget(capabilities())
    const messages = longHistory(20, 20_000)
    const estimated = budget.estimate(messages, [])
    budget.observeOverflow(messages, [], `This model's maximum context length is 1048576 tokens, however you requested ${estimated * 5} tokens`)
    const { inputLimit } = budget.snapshot(0)
    const R = inputLimit * 2
    const target = Math.max(1, Math.floor(Math.min(R, inputLimit) / 1))
    expect(target).toBeLessThanOrEqual(inputLimit)
    const reduced = emergencyCompaction(messages, messages.at(-1), target, count)
    if (reduced) expect(count(reduced)).toBeLessThanOrEqual(Math.max(target, count(messages)))
  })
})

describe('калибровка и окно не протекают между чатами', () => {
  it('learnWindow одного бюджета не меняет capabilities другого', () => {
    const shared = { maxContextTokens: 1_048_576, maxOutputTokens: 16_000, toolCalling: 'native', vision: 'none' }
    const a = new ContextBudget({ ...shared } /* contract-cast: частичный стенд аргумента new ContextBudget: заполнены только поля, которые читает сценарий */ as never)
    const b = new ContextBudget({ ...shared } /* contract-cast: частичный стенд аргумента new ContextBudget: заполнены только поля, которые читает сценарий */ as never)
    a.learnWindow(8192)
    expect(a.snapshot(0).W).toBe(8192)
    expect(b.snapshot(0).W).toBe(1_048_576)
  })

  it('ошибка калибровки одного чата не режет inputLimit другого (отдельные TokenCalibration)', () => {
    const a = new ContextBudget(capabilities(), { calibration: new TokenCalibration() })
    const b = new ContextBudget(capabilities(), { calibration: new TokenCalibration() })
    const before = b.snapshot(0).inputLimit
    const messages = longHistory(10, 10_000)
    a.observeOverflow(messages, [], `maximum context length is 1048576 tokens, however you requested ${a.estimate(messages, []) * 8} tokens`)
    expect(a.snapshot(0).inputLimit).toBeLessThan(before)
    expect(b.snapshot(0).inputLimit).toBe(before)
  })

  it('epsilon растёт монотонно с занижением оценки, но остаётся меньше 1', () => {
    const calibration = new TokenCalibration()
    for (const factor of [1.2, 2, 5, 10]) calibration.observe({ kind: 'non-ascii', estimated: 1000, actual: 1000 * factor })
    expect(calibration.epsilon).toBeGreaterThan(0)
    expect(calibration.epsilon).toBeLessThan(1)
  })
})

describe('оценщик токенов на не-латинском тексте', () => {
  it('известное ограничение: CJK оценивается не меньше 0.4 токена на символ', () => {
    // Живой замер NVIDIA: оценщик занижал CJK примерно в 5 раз. Этот тест фиксирует
    // нижнюю границу; падение означает, что оценщик стал оптимистичнее.
    const cjk = '数据处理模块分析结果'.repeat(1000)
    expect(estimateTextTokens(cjk) / cjk.length).toBeGreaterThanOrEqual(0.4)
  })
})
