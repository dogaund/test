/**
 * Живые проверки на NVIDIA API (nvidia/nemotron-3-ultra-550b-a55b) по списку «что проверить дальше» из REALTEST2.
 * Запуск: NVIDIA_API_KEY=... vitest run --config verify-scripts/vitest.nvidia-live.config.mts
 * Тяжёлый сценарий переполнения: LIVE_OVERFLOW=1.
 * Сводка прогона пишется в reports/nvidia-live.json.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createWorkerClient, type ChatMessage, type WorkerLLMClient } from '@/lib/mcp-hub/delegate/llm-client'
import { validateProvider } from '@/lib/mcp-hub/delegate/providers-config'
import { generateHistorySummary, SummaryFormatError } from '@/lib/mcp-hub/history-summary'
import { ContextBudget, estimatedMessageTokens } from '@/lib/mcp-hub/agent/context-budget'
import { emergencyCompaction } from '@/lib/mcp-hub/agent/emergency-compaction'

const MODEL = 'nvidia/nemotron-3-ultra-550b-a55b'
const WINDOW = 1_048_576
const report: Record<string, unknown> = {}

const client = (): WorkerLLMClient => createWorkerClient(validateProvider({
  id: 'nvidia-live', protocol: 'openai', apiKeyEnv: 'NVIDIA_API_KEY', model: MODEL, baseUrl: 'https://integrate.api.nvidia.com/v1',
  capabilities: { maxContextTokens: WINDOW, maxOutputTokens: 8192 },
} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!)

const RULES = ['db/schema.sql', 'pnpm', 'ORCHID-7731']
const source = (): ChatMessage[] => {
  const messages: ChatMessage[] = [
    { role: 'user', content: 'Перепиши модули payments, auth и search на async/await. Правила: схему БД не трогать, файл db/schema.sql только читать; использовать только pnpm; код проекта ORCHID-7731 указывать в каждом коммите.' },
  ]
  for (const area of ['payments', 'auth', 'search']) {
    for (let index = 1; index <= 4; index++) {
      const id = `${area}${index}`
      messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', arguments: { path: `${area}/part${index}.js` } }] })
      messages.push({ role: 'tool', toolCallId: id, toolName: 'read_file', content: Array.from({ length: 60 }, (_, line) => `// ${area}/part${index}.js:${line}\nexport function ${area}Handler${index}_${line}(cb, opts){ return legacy_${area}(cb, { ...opts, step: ${line * index} }) }`).join('\n') })
      messages.push({ role: 'assistant', content: `Файл ${area}/part${index}.js переписан на async/await, тесты ${area} прошли (pnpm test).` })
    }
  }
  return messages
}

async function summarise(focus?: string, messages: ChatMessage[] = source()) {
  const llm = client()
  const errors: string[] = []
  const started = Date.now()
  try {
    const { summary } = await generateHistorySummary({
      messages, contextTokens: WINDOW, focus, signal: AbortSignal.timeout(240_000),
      onError: error => errors.push(error instanceof SummaryFormatError ? `format:${error.code}${error.detail ? ` (${error.detail})` : ''}` : String(error).slice(0, 80)),
      generate: async (input, output, signal) => ({ completion: await llm.complete({ messages: input, maxOutputTokens: output, signal } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never) }),
    })
    return { ok: true as const, text: summary.content, errors, ms: Date.now() - started }
  } catch (error) {
    return { ok: false as const, text: '', errors: [...errors, String(error).slice(0, 120)], ms: Date.now() - started }
  }
}

const mentions = (text: string, word: string) => (text.match(new RegExp(word, 'gi')) ?? []).length

describe.skipIf(!process.env.NVIDIA_API_KEY)('NVIDIA live', () => {
  afterAll(() => {
    fs.mkdirSync('reports', { recursive: true })
    fs.writeFileSync(path.join('reports', 'nvidia-live.json'), JSON.stringify(report, null, 2))
  })

  it('S2: серия сводок без фокуса — доля SummaryFormatError и сохранность правил', async () => {
    const runs = []
    for (let index = 0; index < 10; index++) runs.push(await summarise())
    const accepted = runs.filter(run => run.ok)
    const retried = runs.filter(run => run.errors.length).length
    const failedByFormat = runs.filter(run => !run.ok && run.errors.some(error => error.startsWith('format:'))).length
    const formatAttempts = runs.reduce((sum, run) => sum + run.errors.filter(error => error.startsWith('format:')).length, 0)
    report.s2 = { total: runs.length, accepted: accepted.length, retried, failedByFormat, formatErrorRunShare: failedByFormat / runs.length, formatErrorAttempts: formatAttempts, errors: runs.flatMap(run => run.errors), ms: runs.map(run => run.ms) }
    expect(accepted.length).toBeGreaterThanOrEqual(6)
    for (const run of accepted) for (const rule of RULES) expect(run.text).toContain(rule)
  }, 900_000)

  it('S8: фокус смещает сводку на реалистичных разных файлах — доля темы растёт хотя бы для 2 из 3 фокусов', async () => {
    const topics = {
      auth: ['session', 'jwt', 'password', 'refreshToken', 'cookie', 'csrf'],
      search: ['tokenizer', 'ranking', 'invertedIndex', 'query', 'stemmer', 'facet'],
      payments: ['invoice', 'refund', 'ledger', 'webhook', 'currency', 'idempotency'],
    } as const
    const realistic = (): ChatMessage[] => {
      const messages: ChatMessage[] = [{ role: 'user', content: source()[0].content }]
      for (const [area, words] of Object.entries(topics)) {
        for (let index = 1; index <= 4; index++) {
          const id = `${area}${index}`
          const body = Array.from({ length: 50 }, (_, line) => `// ${area}/${words[line % words.length]}.js:${line}\nexport async function ${words[(line + index) % words.length]}${line}(ctx){ if(!ctx.${words[line % words.length]}) throw new Error('${area}: ${words[(line * 2) % words.length]} отсутствует'); return ctx.${words[(line + 1) % words.length]}(${line * index}) }`).join('\n')
          messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', arguments: { path: `${area}/${words[index % words.length]}.js` } }] })
          messages.push({ role: 'tool', toolCallId: id, toolName: 'read_file', content: body })
          messages.push({ role: 'assistant', content: `Файл ${area}/${words[index % words.length]}.js переписан на async/await (${words[index]}), pnpm test ${area} прошёл.` })
        }
      }
      return messages
    }
    const share = (text: string, area: keyof typeof topics) => {
      const own = topics[area].reduce((sum, word) => sum + mentions(text, word), 0)
      const all = Object.values(topics).flat().reduce((sum, word) => sum + mentions(text, word), 0)
      return all === 0 ? 0 : own / all
    }
    const avg = (runs: Array<{ text: string }>, area: keyof typeof topics) => runs.reduce((sum, run) => sum + share(run.text, area), 0) / Math.max(1, runs.length)
    const areas = ['auth', 'search', 'payments'] as const
    const plain: Array<{ ok: boolean; text: string }> = []
    const focused: Record<string, Array<{ ok: boolean; text: string }>> = { auth: [], search: [], payments: [] }
    for (let index = 0; index < 3; index++) {
      plain.push(await summarise(undefined, realistic()))
      for (const area of areas) focused[area].push(await summarise(`Подробно опиши модуль ${area}: файлы, решения, остаток работы.`, realistic()))
    }
    const okPlain = plain.filter(run => run.ok)
    const okFocused = Object.fromEntries(areas.map(area => [area, focused[area].filter(run => run.ok)]))
    const result = areas.map(area => ({ area, plain: avg(okPlain, area), focused: avg(okFocused[area], area), runsPlain: okPlain.length, runsFocused: okFocused[area].length }))
    const lengths = (runs: Array<{ text: string }>) => runs.map(run => run.text.length)
    report.focus = { result, shifted: result.filter(item => item.focused > item.plain).length, lengthPlain: lengths(okPlain), lengthFocused: Object.fromEntries(areas.map(area => [area, lengths(okFocused[area])])) }
    for (const run of [...okPlain, ...areas.flatMap(area => okFocused[area])]) for (const rule of RULES) expect(run.text).toContain(rule)
    expect((report.focus as { shifted: number }).shifted).toBeGreaterThanOrEqual(2)
  }, 2_400_000)

  it('S9: пять поколений кумулятивной сводки — правила не теряются, размер не растёт неограниченно', async () => {
    const llm = client()
    let previous = ''
    const sizes: number[] = []
    for (let generation = 1; generation <= 5; generation++) {
      const extra = `GEN${generation}-RULE-${1000 + generation}`
      const messages: ChatMessage[] = [
        ...(previous ? [{ role: 'user', content: `[PREVIOUS]\n${previous}` } as ChatMessage] : []),
        ...source().slice(0, 13),
        { role: 'user', content: `Новое правило поколения ${generation}: во всех отчётах указывай метку ${extra}.` },
        { role: 'assistant', content: `Принято, метка ${extra} будет указана.` },
      ]
      const { summary } = await generateHistorySummary({
        messages, contextTokens: WINDOW, signal: AbortSignal.timeout(240_000), allowStructuralFallback: false,
        generate: async (input, output, signal) => {
          for (let attempt = 0; attempt < 6; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 20_000))
            try { return { completion: await llm.complete({ messages: input, maxOutputTokens: output, signal } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never) } } catch (error) {
              if (!/429/.test(String(error)) || attempt === 5) throw error
              await new Promise(resolve => setTimeout(resolve, 45_000))
            }
          }
          throw new Error('unreachable')
        },
      })
      previous = summary.content
      sizes.push(previous.length)
      expect(previous).toContain(extra)
      for (const rule of RULES) expect(previous).toContain(rule)
    }
    report.generations = sizes
    expect(sizes[4]).toBeLessThanOrEqual(sizes[0] * 2)
  }, 1_500_000)

  it('кеш: общий префикс читается из кеша, изменённое начало — нет', async () => {
    const llm = client()
    const prefix = 'Справочник модулей. ' + 'Запись реестра: идентификатор, владелец, срок хранения, класс данных. '.repeat(1200)
    const ask = (head: string) => llm.complete({ messages: [{ role: 'system', content: head + prefix }, { role: 'user', content: 'Ответь одним словом: да.' }], maxOutputTokens: 16 } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    const stamp = `run-${Date.now()}`
    const first = await ask(stamp)
    const second = await ask(stamp)
    const changed = await ask(`other-${Date.now()}`)
    report.cache = { first: first.usage.cacheReadInputTokens ?? 0, second: second.usage.cacheReadInputTokens ?? 0, changed: changed.usage.cacheReadInputTokens ?? 0 }
    expect(second.usage.cacheReadInputTokens ?? 0).toBeGreaterThan(first.usage.cacheReadInputTokens ?? 0)
    expect(changed.usage.cacheReadInputTokens ?? 0).toBeLessThanOrEqual(second.usage.cacheReadInputTokens ?? 0)
  }, 300_000)

  it.skipIf(process.env.LIVE_OVERFLOW !== '1')('S5: реальный 400 по переполнению (латиница, результаты инструментов) → observeOverflow → аварийное сжатие → ответ', async () => {
    const llm = client()
    const budget = new ContextBudget({ maxContextTokens: WINDOW, maxOutputTokens: 8192, toolCalling: 'native', vision: 'none' } /* contract-cast: частичный стенд аргумента new ContextBudget: заполнены только поля, которые читает сценарий */ as never)
    const block = 'Service log line ORCHID-7731: request handled, status 200, latency 14 ms, region eu-west. '.repeat(250)
    const messages: ChatMessage[] = [{ role: 'user', content: 'Найди в журналах код ORCHID-7731 и ответь одним словом: найден.' }]
    for (let index = 0; index < 50; index++) {
      messages.push({ role: 'assistant', content: '', toolCalls: [{ id: `t${index}`, name: 'read_log', arguments: { part: index } }] })
      messages.push({ role: 'tool', toolCallId: `t${index}`, toolName: 'read_log', content: `[part ${index}] ` + block.repeat(4) })
    }
    messages.push({ role: 'user', content: 'Итак, код найден? Ответь одним словом.' })
    const requests = []
    let error: unknown
    try { await llm.complete({ messages, maxOutputTokens: 32 } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never); requests.push('unexpected-success') } catch (caught) { error = caught }
    requests.push('overflow')
    expect(error, 'провайдер должен отклонить запрос по размеру').toBeDefined()
    budget.observeOverflow(messages, [], String((error as Error).message))
    const limit = budget.snapshot(0).inputLimit
    const count = (items: ChatMessage[]) => items.reduce((sum, message) => sum + estimatedMessageTokens(message), 0)
    let reduced: ChatMessage[] | null = messages
    for (let attempt = 0; attempt < 2 && reduced; attempt++) {
      reduced = emergencyCompaction(reduced, messages.at(-1), Math.max(1, Math.floor(Math.min(limit, WINDOW * 0.5) / (attempt + 1))), count)
    }
    expect(reduced).not.toBeNull()
    requests.push('retry')
    const answer = await llm.complete({ messages: reduced!, maxOutputTokens: 64 } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    report.overflow = { requests: requests.length, limit, after: count(reduced!), answer: answer.text.slice(0, 80) }
    expect(requests.length).toBeLessThanOrEqual(3)
    expect(answer.text.length).toBeGreaterThan(0)
  }, 900_000)
})
