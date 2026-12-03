/**
 * TZ2 пп. 1.1 и 1.2.
 * 1.1: `observeOverflow` понимает формулировки OpenAI, vLLM и NVIDIA («resulted in N tokens»).
 * 1.2: цель аварийного сжатия — min(R, inputLimit), калибровка не режет inputLimit ниже половины окна.
 */
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/lib/mcp-hub/delegate/llm-client'
import { ContextBudget, TokenCalibration, estimatedMessageTokens } from '@/lib/mcp-hub/agent/context-budget'
import { ContextPolicy } from '@/lib/mcp-hub/agent/context-policy'
import { canEmergencyCompact, emergencyCompaction, emergencyTarget } from '@/lib/mcp-hub/agent/emergency-compaction'
import { contextFailure } from '@/lib/mcp-hub/agent/context-overflow'
import { parseOverflowError } from '@/lib/mcp-hub/agent/overflow-parse'
import { parseContextLimit } from '@/lib/mcp-hub/delegate/llm-client'

const WINDOW = 1_048_576
const capabilities = (maxContextTokens = 2_000_000) => ({ maxContextTokens, maxOutputTokens: 16_000, toolCalling: 'native', vision: 'none' }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
const budget = (maxContextTokens?: number) => new ContextBudget(capabilities(maxContextTokens), { calibration: new TokenCalibration() })
const history = (turns: number, text = 'Результат анализа модуля, строка данных 0123456789. '): ChatMessage[] =>
  Array.from({ length: turns }, (_, index) => [
    { role: 'user', content: `Запрос ${index + 1}` },
    { role: 'assistant', content: text.repeat(40) },
  ] as ChatMessage[]).flat()

const REAL_ERRORS = {
  openai: { text: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130500 tokens. Please reduce the length of the messages.", window: 128_000, actual: 130_500 },
  vllm: { text: "This model's maximum context length is 4096 tokens. However, you requested 5000 tokens (4000 in the messages, 1000 in the completion). Please reduce the length of the messages or completion.", window: 4096, actual: 5000 },
  nvidia: { text: `Error code: 400 - {'object': 'error', 'message': "This model's maximum context length is ${WINDOW} tokens. However, your messages resulted in 1100022 tokens. Please reduce the length of the messages.", 'type': 'BadRequestError', 'code': 400}`, window: WINDOW, actual: 1_100_022 },
  anthropic: { text: 'prompt is too long: 1100022 tokens > 1048576 maximum', window: WINDOW, actual: 1_100_022 },
} as const

describe('1.1 observeOverflow: реальные тексты ошибок', () => {
  for (const [name, error] of Object.entries(REAL_ERRORS)) {
    it(`${name}: одинаково выделяет окно и число токенов`, () => {
      expect(parseOverflowError(error.text)).toEqual({ window: error.window, actual: error.actual })
      const messages = history(6)
      const target = budget()
      target.observeOverflow(messages, [], error.text)
      expect(target.snapshot(0).W).toBe(error.window)
      expect(target.estimate(messages, [])).toBe(error.actual)
      expect(target.estimateSource).toBe('count_tokens')
    })
  }

  it('NVIDIA: калибровка запоминает факт, а не оценку', () => {
    const messages = history(6)
    const target = budget()
    const guess = target.estimate(messages, [])
    target.observeOverflow(messages, [], REAL_ERRORS.nvidia.text)
    expect(target.calibration.export()).toEqual([{ kind: 'mixed', estimated: guess, actual: 1_100_022 }])
  })

  it('текст без чисел ничего не калибрует и не меняет окно', () => {
    const messages = history(6)
    const target = budget()
    const before = target.estimate(messages, [])
    target.observeOverflow(messages, [], 'Request too large for this model. Please reduce the length of the messages.')
    expect(target.calibration.export()).toEqual([])
    expect(target.snapshot(0).W).toBe(2_000_000)
    expect(target.estimate(messages, [])).toBe(before)
  })

  it('числа с запятыми и пробелами-разделителями', () => {
    expect(parseOverflowError('maximum context length is 1,048,576 tokens. However, your messages resulted in 1,100,022 tokens')).toEqual({ window: WINDOW, actual: 1_100_022 })
    expect(parseOverflowError('maximum context length is 1 048 576 tokens. However, you requested 1 100 022 tokens')).toEqual({ window: WINDOW, actual: 1_100_022 })
    expect(parseOverflowError('prompt is too long: 1,100,022 tokens > 1,048,576 maximum')).toEqual({ window: WINDOW, actual: 1_100_022 })
    expect(parseOverflowError('maximum context length is 8192 tokens')).toEqual({ window: 8192 })
  })

  it('parseContextLimit и contextFailure видят тот же текст NVIDIA', () => {
    expect(parseContextLimit(REAL_ERRORS.nvidia.text)).toBe(WINDOW)
    expect(contextFailure(REAL_ERRORS.nvidia.text)).toEqual({ kind: 'window', windowTokens: WINDOW, inputTokens: 1_100_022 })
    expect(contextFailure(REAL_ERRORS.vllm.text)).toEqual({ kind: 'window', windowTokens: 4096, inputTokens: 5000 })
  })
})

describe('1.2 калибровка не режет inputLimit ниже половины окна', () => {
  it('серия замеров с занижением оценки ×5 и ×10', () => {
    const target = new ContextBudget(capabilities(WINDOW), { calibration: new TokenCalibration() })
    const messages = history(10)
    const free = target.snapshot(0)
    const floor = Math.floor((free.W - free.Oneed) * (1 - .5))
    for (const factor of [5, 5, 10, 5]) {
      target.observeOverflow(messages, [], `maximum context length is ${WINDOW} tokens. However, you requested ${target.estimate(messages, []) * factor + factor} tokens.`)
      expect(target.snapshot(0).inputLimit).toBeGreaterThanOrEqual(floor)
    }
    expect(target.epsilon).toBeLessThanOrEqual(.5)
  })

  it('до исправления ошибка ×5 оставляла ≈ 203 тыс. при окне 1 048 576', () => {
    const calibration = new TokenCalibration()
    calibration.observe({ kind: 'mixed', estimated: 242_000, actual: 1_190_000 })
    expect(calibration.epsilon).toBeGreaterThan(.79)
    const target = new ContextBudget(capabilities(WINDOW), { calibration })
    expect(target.snapshot(0).inputLimit).toBeGreaterThan(500_000)
  })

  it('статическая калибровка из capabilities не ограничивается', () => {
    const target = new ContextBudget({ ...(capabilities(WINDOW) as object), tokenCalibration: { epsilon: .7 } } /* contract-cast: частичный стенд аргумента new ContextBudget: заполнены только поля, которые читает сценарий */ as never, { calibration: new TokenCalibration() })
    expect(target.epsilon).toBe(.7)
  })
})

describe('1.2 цель аварийного сжатия', () => {
  it('emergencyTarget = min(R, inputLimit), каждый проход вдвое глубже', () => {
    expect(emergencyTarget(249_761, 203_000, 0)).toBe(203_000)
    expect(emergencyTarget(249_761, 883_522, 0)).toBe(249_761)
    expect(emergencyTarget(249_761, 203_000, 1)).toBe(101_500)
    expect(emergencyTarget(249_761, 203_000, 2)).toBe(67_666)
    expect(emergencyTarget(0, 0, 0)).toBe(1)
    expect(emergencyTarget(100, 100, -1)).toBe(100)
  })

  it('реактивный путь: после 400 цель не выше inputLimit, второй проход ниже первого, всего не больше двух сжатий', () => {
    const target = budget(WINDOW)
    const messages = history(60, 'Данные модуля с кириллицей и цифрами 0123456789. ')
    const raw = target.estimate(messages, [])
    target.observeOverflow(messages, [], `maximum context length is ${WINDOW} tokens. However, you requested ${raw * 5} tokens.`)
    const count = (value: ChatMessage[]) => target.estimate(value, [])
    const policy = ContextPolicy(target.snapshot(count(messages)), target.capabilities, 'quality', { growths: target.growth })
    const state = { count: 0, tokensAfter: 0 }
    let current = messages
    const targets: number[] = []
    while (canEmergencyCompact(state, count(current), emergencyTarget(policy.R, target.snapshot(0).inputLimit, state.count))) {
      const limit = emergencyTarget(policy.R, target.snapshot(0).inputLimit, state.count)
      expect(limit).toBeLessThanOrEqual(target.snapshot(0).inputLimit)
      targets.push(limit)
      const reduced = emergencyCompaction(current, current.at(-1), limit, count)
      if (!reduced) break
      current = reduced
      state.count++
      state.tokensAfter = count(current)
    }
    expect(state.count).toBeLessThanOrEqual(2)
    if (targets.length === 2) expect(targets[1]).toBeLessThan(targets[0])
    expect(current.length).toBeLessThanOrEqual(messages.length)
    expect(messages.reduce((sum, message) => sum + estimatedMessageTokens(message), 0)).toBeGreaterThan(0)
  })
})
