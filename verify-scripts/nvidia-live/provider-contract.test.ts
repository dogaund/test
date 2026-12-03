/**
 * Живой контракт провайдера: как клиент хаба разговаривает с NVIDIA (usage, tool calls, reasoning, стрим, ошибки, кеш).
 * Запуск: vitest run --config verify-scripts/vitest.nvidia-live.config.mts verify-scripts/nvidia-live/provider-contract.test.ts
 * Наблюдения пишутся в reports/provider-contract.json; расхождения с ожиданиями попадают в поле `defects`.
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createWorkerClient, discoverModels, ProviderError, type ChatMessage, type ToolDef, type WorkerLLMClient } from '@/lib/mcp-hub/delegate/llm-client'
import { validateProvider } from '@/lib/mcp-hub/delegate/providers-config'

const MODEL = process.env.NVIDIA_TEST_MODEL ?? 'nvidia/nemotron-3-ultra-550b-a55b'
const BASE = 'https://integrate.api.nvidia.com/v1'
const observed: Record<string, unknown> = {}
const defects: string[] = []

const provider = (extra: Record<string, unknown> = {}, apiKeyEnv = 'NVIDIA_API_KEY') => validateProvider({
  id: 'nvidia-contract', protocol: 'openai', apiKeyEnv, model: MODEL, baseUrl: BASE,
  capabilities: { maxContextTokens: 1_048_576, maxOutputTokens: 8192 }, ...extra,
} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
const client = (extra: Record<string, unknown> = {}): WorkerLLMClient => createWorkerClient(provider(extra))

const weather: ToolDef = {
  name: 'get_weather', description: 'Погода в городе',
  inputSchema: { type: 'object', properties: { city: { type: 'string' }, unit: { type: 'string', enum: ['c', 'f'] } }, required: ['city'] },
}
const effort = MODEL.includes('ultra') ? ({ reasoningEffort: 'high' } as const) : {}
const user = (content: string): ChatMessage => ({ role: 'user', content })

afterAll(() => {
  fs.mkdirSync('reports', { recursive: true })
  fs.writeFileSync(path.join('reports', 'provider-contract.json'), JSON.stringify({ model: MODEL, date: new Date().toISOString(), defects, observed }, null, 2))
})

describe('NVIDIA: контракт клиента', () => {
  it('P1 обычный ответ: usage, finishReason, стрим и тайминги', async () => {
    const deltas: string[] = []
    const result = await client().complete({ messages: [user('Ответь одним словом: столица Франции?')], maxOutputTokens: 400, onTextDelta: delta => deltas.push(delta) })
    observed.P1 = { text: result.text, usage: result.usage, usageReported: result.usageReported, finishReason: result.finishReason, deltas: deltas.length, timing: result.timing, reasoningChars: result.reasoning?.length ?? 0, diagnostics: result.responseDiagnostics }
    if (!result.usageReported?.input || !result.usageReported?.output) defects.push('P1: usage не отдан провайдером полностью')
    if (!/Париж|Paris/i.test(result.text)) defects.push(`P1: неожиданный текст: ${result.text.slice(0, 80)}`)
    if (deltas.length === 0) defects.push('P1: onTextDelta не вызывался (нет стрима)')
    expect(result.text.length).toBeGreaterThan(0)
  }, 120_000)

  it('P2 нативный tool call и возврат результата', async () => {
    const ask = [user('Какая погода в Берлине? Используй инструмент.')]
    const first = await client().complete({ messages: ask, tools: [weather], maxOutputTokens: 800 })
    observed.P2a = { text: first.text, toolCalls: first.toolCalls, finishReason: first.finishReason, usage: first.usage }
    if (first.toolCalls.length !== 1 || first.toolCalls[0].name !== 'get_weather') defects.push(`P2: ожидался один вызов get_weather, получено ${JSON.stringify(first.toolCalls)}`)
    const call = first.toolCalls[0]
    if (!call) return
    const messages: ChatMessage[] = [...ask, { role: 'assistant', content: first.text, toolCalls: [call] }, { role: 'tool', toolCallId: call.id, toolName: call.name, content: '{"temp":7,"sky":"дождь"}' }]
    const second = await client().complete({ messages, tools: [weather], maxOutputTokens: 800 })
    observed.P2b = { text: second.text, toolCalls: second.toolCalls, finishReason: second.finishReason }
    if (!/7/.test(second.text)) defects.push('P2: финальный ответ не использует результат инструмента')
    expect(second.toolCalls.length).toBe(0)
  }, 180_000)

  it('P3 параллельные tool calls', async () => {
    const result = await client().complete({ messages: [user('Узнай погоду сразу в Париже и в Риме, вызови инструмент дважды в одном ответе.')], tools: [weather], maxOutputTokens: 1000 })
    observed.P3 = { toolCalls: result.toolCalls, finishReason: result.finishReason }
    if (new Set(result.toolCalls.map(call => call.id)).size !== result.toolCalls.length) defects.push('P3: повторяющиеся id вызовов')
    if (result.toolCalls.length < 2) defects.push(`P3: параллельных вызовов ${result.toolCalls.length} (ожидалось 2)`)
  }, 120_000)

  it('P4 reasoning effort: none и high', async () => {
    const toggleOnly = /3\.5-super-vl/.test(MODEL)
    const question = [user('Сколько будет 17 * 23 - 41? Ответь числом.')]
    const low = await client().complete({ messages: question, reasoningEffort: toggleOnly ? 'off' : 'none', maxOutputTokens: 3000 })
    const high = await client().complete({ messages: question, reasoningEffort: toggleOnly ? 'on' : 'high', maxOutputTokens: 6000 })
    const view = (value: typeof low) => ({ text: value.text, reasoningTokens: value.usage.reasoningTokens, outputTokens: value.usage.outputTokens, reasoningChars: value.reasoning?.length ?? 0, finishReason: value.finishReason })
    observed.P4 = { low: view(low), high: view(high) }
    for (const [name, value] of [['none', low], ['high', high]] as const) if (!/350/.test(value.text)) defects.push(`P4 ${name}: ответ не 350: ${value.text.slice(0, 80)}`)
    if ((high.usage.outputTokens ?? 0) <= (low.usage.outputTokens ?? 0)) defects.push('P4: effort high не увеличил вывод относительно none (управление игнорируется?)')
  }, 240_000)

  it('P5 обрезка по max_tokens', async () => {
    const result = await client().complete({ messages: [user('Напиши длинное эссе о море на 2000 слов.')], maxOutputTokens: 30 })
    observed.P5 = { finishReason: result.finishReason, text: result.text.slice(0, 80), outputTokens: result.usage.outputTokens }
    if (!/length|max/i.test(result.finishReason)) defects.push(`P5: finishReason при обрезке = ${result.finishReason}`)
  }, 120_000)

  it('P6 кеш префикса: повтор большого префикса', async () => {
    const prefix = Array.from({ length: 400 }, (_, index) => `Правило ${index}: функция handler${index} обязана вернуть Promise и не выбрасывать исключений.`).join('\n')
    const options = { messages: [user(`${prefix}\n\nСколько правил выше? Ответь числом.`)], maxOutputTokens: 600, cacheKey: 'contract-cache-1' }
    const first = await client().complete(options)
    const second = await client().complete(options)
    observed.P6 = { first: first.usage, second: second.usage }
    if (!second.usage.observedCacheFields) defects.push('P6: провайдер не отдаёт поля кеша (учёт cached_tokens невозможен)')
  }, 240_000)

  it('P7 ошибки: неверный ключ, неверная модель', async () => {
    process.env.NVIDIA_BAD_KEY = 'nvapi-invalid'
    const out: Record<string, unknown> = {}
    const cases: Array<[string, () => Promise<unknown>]> = [
      ['badKey', () => createWorkerClient(provider({}, 'NVIDIA_BAD_KEY')).complete({ messages: [user('hi')], maxOutputTokens: 5 })],
      ['badModel', () => createWorkerClient(provider({ model: 'nvidia/does-not-exist-9000' })).complete({ messages: [user('hi')], maxOutputTokens: 5 })],
    ]
    for (const [name, run] of cases) {
      try { await run(); out[name] = 'NO_ERROR'; defects.push(`P7 ${name}: ошибка не возникла`) } catch (error) {
        const e = error as ProviderError
        out[name] = { name: e.name, status: e.status, kind: e.kind, details: e.responseDetails, message: String(e.message).slice(0, 220) }
      }
    }
    observed.P7 = out
    const key = out.badKey as { status?: number } | string
    if (typeof key === 'object' && ![401, 403].includes(Number(key.status))) defects.push(`P7: неверный ключ вернул статус ${key.status}`)
    const model = out.badModel as { status?: number } | string
    if (typeof model === 'object' && ![400, 404].includes(Number(model.status))) defects.push(`P7: неверная модель вернула статус ${model.status}`)
  }, 180_000)

  it('P8 discoverModels: модель найдена, окно и возможности', async () => {
    const models = await discoverModels(provider())
    const found = models.find(model => model.id === MODEL)
    observed.P8 = { total: models.length, found, sample: models.slice(0, 3).map(model => model.id) }
    if (!found) defects.push('P8: рабочая модель отсутствует в discoverModels')
    else if (!found.contextTokens) defects.push('P8: у модели не определено окно контекста')
    else if (MODEL.includes('ultra') && found.contextTokens < 1_000_000) defects.push(`P8: окно ${found.contextTokens}, реальное 1048576`)
    if (found && !found.registrySource) defects.push('P8: нет метаданных реестра')
    if (found?.registrySource === 'consensus') defects.push('P8: взят консенсус вместо точной записи nvidia')
  }, 120_000)

  it('P9 probe: короткий реальный запрос', async () => {
    const result = await client().probe(AbortSignal.timeout(90_000))
    observed.P9 = result
    if (!result.outputTokens) defects.push('P9: probe не вернул токены вывода')
  }, 120_000)
  it('P10 сложная схема: вложенный объект, anyOf, массив, enum', async () => {
    const edit: ToolDef = {
      name: 'apply_edits', description: 'Применить правки к файлам',
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['edits'],
        properties: {
          dryRun: { type: 'boolean' },
          edits: { type: 'array', minItems: 1, items: { type: 'object', required: ['path', 'change'], properties: {
            path: { type: 'string' },
            change: { anyOf: [
              { type: 'object', required: ['kind', 'text'], properties: { kind: { const: 'append' }, text: { type: 'string' } } },
              { type: 'object', required: ['kind', 'from', 'to'], properties: { kind: { const: 'replace' }, from: { type: 'string' }, to: { type: 'string' } } },
            ] },
          } } },
        },
      },
    }
    const result = await client().complete({ messages: [user('В файле a.ts замени "foo" на "bar", а в b.ts допиши строку "// end". Вызови apply_edits с dryRun=true.')], tools: [edit], maxOutputTokens: 1500 })
    observed.P10 = { toolCalls: result.toolCalls, finishReason: result.finishReason }
    const args = result.toolCalls[0]?.arguments as { dryRun?: unknown; edits?: Array<{ path?: string; change?: { kind?: string } }> } | undefined
    if (!args) defects.push('P10: вызов не получен')
    else {
      if (args.dryRun !== true) defects.push(`P10: dryRun=${JSON.stringify(args.dryRun)}`)
      if (!Array.isArray(args.edits) || args.edits.length !== 2) defects.push(`P10: правок ${Array.isArray(args.edits) ? args.edits.length : 'нет'}, ожидалось 2`)
      else if (!args.edits.some(e => e.change?.kind === 'replace') || !args.edits.some(e => e.change?.kind === 'append')) defects.push('P10: kind не соответствует anyOf')
    }
  }, 120_000)

  it('P11 длинный аргумент с кодом: кавычки, переводы строк, юникод', async () => {
    const writeFile: ToolDef = { name: 'write_file', description: 'Записать файл целиком', inputSchema: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } } } }
    const result = await client().complete({ messages: [user('Создай файл src/greet.ts через write_file: функция greet(name: string) возвращает `Привет, ${name}! "Добро пожаловать" \\n`, плюс ещё 15 небольших экспортируемых функций-помощников с JSDoc. Весь код в одном вызове.')], tools: [writeFile], maxOutputTokens: 6000 })
    observed.P11 = { finishReason: result.finishReason, calls: result.toolCalls.length, contentChars: String((result.toolCalls[0]?.arguments as { content?: string } | undefined)?.content ?? '').length, invalidJson: result.responseDiagnostics?.invalidJson, head: String((result.toolCalls[0]?.arguments as { content?: string } | undefined)?.content ?? '').slice(0, 160) }
    const content = String((result.toolCalls[0]?.arguments as { content?: string } | undefined)?.content ?? '')
    if (result.toolCalls.length !== 1) defects.push(`P11: вызовов ${result.toolCalls.length}, finish=${result.finishReason}`)
    else if (!content.includes('Добро пожаловать') || !content.includes('greet')) defects.push('P11: содержимое файла повреждено при разборе аргументов')
    if ((result.responseDiagnostics?.invalidJson ?? 0) > 0) defects.push(`P11: невалидных JSON-кадров ${result.responseDiagnostics?.invalidJson}`)
  }, 240_000)

  it('P12 инструмент без аргументов и с пустым объектом', async () => {
    const list: ToolDef = { name: 'list_files', description: 'Список файлов проекта, без параметров', inputSchema: { type: 'object', properties: {} } }
    const result = await client().complete({ messages: [user('Покажи список файлов проекта.')], tools: [list], maxOutputTokens: 600 })
    observed.P12 = { toolCalls: result.toolCalls, finishReason: result.finishReason }
    if (result.toolCalls.length !== 1) defects.push(`P12: вызовов ${result.toolCalls.length}`)
    else if (typeof result.toolCalls[0].arguments !== 'object' || result.toolCalls[0].arguments === null) defects.push(`P12: arguments не объект: ${JSON.stringify(result.toolCalls[0].arguments)}`)
  }, 120_000)

  it('P13 рассуждение high + инструмент, затем продолжение хода', async () => {
    const ask = [user('Реши 123*456 в уме, потом запиши результат инструментом save_result(value: number).')]
    const save: ToolDef = { name: 'save_result', description: 'Сохранить число', inputSchema: { type: 'object', required: ['value'], properties: { value: { type: 'number' } } } }
    const first = await client().complete({ messages: ask, tools: [save], ...effort, maxOutputTokens: 6000 })
    observed.P13a = { toolCalls: first.toolCalls, reasoningChars: first.reasoning?.length ?? 0, thinkingBlocks: first.thinkingBlocks?.length ?? 0, finishReason: first.finishReason, text: first.text.slice(0, 120) }
    const call = first.toolCalls[0]
    if (!call) { defects.push(`P13: вызова нет, finish=${first.finishReason}`); return }
    if (Number((call.arguments as { value?: unknown }).value) !== 56088) defects.push(`P13: значение ${JSON.stringify((call.arguments as { value?: unknown }).value)} вместо 56088`)
    const next: ChatMessage[] = [...ask, { role: 'assistant', content: first.text, toolCalls: [call] }, { role: 'tool', toolCallId: call.id, toolName: call.name, content: 'ok' }]
    const second = await client().complete({ messages: next, tools: [save], ...effort, maxOutputTokens: 3000 })
    observed.P13b = { text: second.text.slice(0, 160), toolCalls: second.toolCalls.length, finishReason: second.finishReason }
    if (!second.text.trim() && second.toolCalls.length === 0) defects.push('P13: после результата инструмента пустой ответ без вызовов')
  }, 300_000)
})
