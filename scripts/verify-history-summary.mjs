import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
const loadTypeScript = createRequire(import.meta.url)

// This core suite needs TypeScript only, not the app's native/database dependencies.
loadTypeScript.extensions['.ts'] = (module, filename) => {
  const source = fs.readFileSync(filename, 'utf8')
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: filename, reportDiagnostics: true,
  })
  const errors = (output.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error)
  assert.equal(errors.length, 0, ts.formatDiagnosticsWithColorAndContext(errors, {
    getCanonicalFileName: f => f, getCurrentDirectory: process.cwd, getNewLine: () => '\n',
  }))
  module._compile(output.outputText, filename)
}
const root = fileURLToPath(new URL('..', import.meta.url))
const { generateHistorySummary, summaryRequest, summaryPromptTokens, summaryOutputBudget, parseHistorySummary, splitSummarySources, summaryNote, SUMMARY_INSTRUCTION } = loadTypeScript(path.join(root, 'lib/mcp-hub/history-summary.ts'))
const { resolveTokenEconomy } = loadTypeScript(path.join(root, 'lib/mcp-hub/agent/token-economy-settings.ts'))
const empty = { goal: [], constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] }
const source = [{ role: 'user', content: 'Сохранить все требования и продолжить работу. '.repeat(100) }]
const makeCompletion = (overrides = {}) => ({ text: JSON.stringify({ ...empty, goal: [{ text: 'Продолжить работу без повторения ошибок', sources: ['s1'], status: 'unknown' }] }), toolCalls: [], finishReason: 'stop', usage: { inputTokens: 100, outputTokens: 50 }, timing: { ttftMs: null, genMs: null }, ...overrides })
const options = overrides => ({ messages: source, contextTokens: 32000, signal: new AbortController().signal, generate: async () => ({ completion: makeCompletion() }), ...overrides })

for (const reason of ['length', 'max_tokens', 'max_output_tokens', 'incomplete', 'model_length']) {
  test(`rejects even complete JSON when finishReason=${reason} and retries from originals`, async () => {
    const inputs = [], outputs = []
    const result = await generateHistorySummary(options({ generate: async (input, output) => {
      inputs.push(input); outputs.push(output)
      return { completion: makeCompletion(inputs.length === 1 ? { finishReason: reason } : {}) }
    } }))
    assert.equal(inputs.length, 2)
    assert.equal(inputs[0][1].content, inputs[1][1].content)
    assert.match(inputs[1][0].content, /Предыдущая попытка/)
    assert.ok(outputs.every(output => output > 1000 && Number.isFinite(output)))
    assert.match(result.summary.content, /Продолжить работу/)
  })
}
test('scales summary output to the source without exceeding the model window', async () => {
  let output
  const target = Math.min(8192, Math.max(1536, Math.ceil(summaryPromptTokens(source) * .4) + 1024))
  await generateHistorySummary(options({ generate: async (input, limit) => {
    output = limit
    assert.equal(limit, target)
    assert.ok(summaryPromptTokens(input) + limit + 512 <= 32000)
    return { completion: makeCompletion() }
  } }))
  assert.ok(output >= 1536 && output <= 8192)
  assert.equal(summaryOutputBudget(1000, 32000, 2048), 2048)
  assert.equal(summaryOutputBudget(40000, 32000), 0)
  assert.equal(summaryOutputBudget(1000, Infinity), 14488)
})
test('model output cap applies to both attempts', async () => {
  const outputs = []
  await generateHistorySummary(options({ modelOutputLimit: 1024, generate: async (_, output) => {
    outputs.push(output)
    return { completion: makeCompletion(outputs.length === 1 ? { finishReason: 'length' } : {}) }
  } }))
  assert.deepEqual(outputs, [1024, 1024])
})
test('supports long evidence-backed entries instead of old arbitrary row/character limits', () => {
  const text = 'Требование '.repeat(1800)
  const rows = Array.from({ length: 110 }, () => ({ text: 'Проверка', sources: ['s1'], status: 'done' }))
  const result = parseHistorySummary(JSON.stringify({ ...empty, constraints: [{ text, sources: ['s1'], status: 'unknown' }], checks: rows }), ['s1'])
  assert.ok(result.content.includes(text.trim()))
  assert.equal(result.rows.checks.length, 110)
  assert.match(result.content, /заявлено выполненным; требуется проверка/)
})
test('rejects malformed JSON, missing fields, invented sources and invalid rows', () => {
  for (const text of ['{"goal":', 'null', '[]', '{}', JSON.stringify({ ...empty, goal: [null] }), JSON.stringify({ ...empty, goal: [{ text: 'fake', sources: ['invented'], status: 'done' }] })]) {
    assert.throws(() => parseHistorySummary(text, ['s1']))
  }
})
test('does not retry quota denial, content refusal or oversized requests', async () => {
  for (const status of [400, 401, 403, 413, 429]) {
    let calls = 0
    await assert.rejects(generateHistorySummary(options({ generate: async () => { calls++; throw Object.assign(new Error('quota'), { status }) } })))
    assert.equal(calls, 1)
  }
})
test('retries a transient transport failure and counts both attempts', async () => {
  let calls = 0, starts = 0, failed = 0, responses = 0
  await generateHistorySummary(options({ onAttempt: () => starts++, onError: () => failed++, onResponse: () => responses++, generate: async () => {
    calls++
    if (calls === 1) throw new TypeError('fetch failed')
    return { completion: makeCompletion() }
  } }))
  assert.deepEqual([calls, starts, failed, responses], [2, 2, 1, 1])
})
test('cancellation stops a hung client and a late response is not applied', async () => {
  const abort = new AbortController()
  let finish, responses = 0
  const result = generateHistorySummary(options({ signal: abort.signal, onResponse: () => responses++, generate: async () => new Promise(resolve => { finish = resolve }) }))
  abort.abort()
  await assert.rejects(result)
  finish({ completion: makeCompletion() })
  await Promise.resolve()
  assert.equal(responses, 0)
})
test('changed history invalidates a completed response', async () => {
  let valid = true
  await assert.rejects(generateHistorySummary(options({ valid: () => valid, generate: async () => {
    valid = false
    return { completion: makeCompletion() }
  } })), /история изменились/)
})
test('request limit preserves the useful original failure', async () => {
  let calls = 0
  await assert.rejects(generateHistorySummary(options({ canRequest: () => calls < 1, generate: async () => {
    calls++
    return { completion: makeCompletion({ text: '{"goal":' }) }
  } })), /некорректный JSON/)
  assert.equal(calls, 1)
})
test('chunks preserve every source character, tool arguments, order and Unicode pairs', () => {
  const content = 'строка 😀 "quoted" \\path\n'.repeat(3000)
  const messages = [{ role: 'assistant', content, toolCalls: [{ id: 'call', name: 'read', arguments: { path: '/src/project.ts' } }] }]
  const chunks = splitSummarySources(messages, 10000)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.flat().map(m => m.content).join(''), content)
  assert.deepEqual(chunks[0][0].toolCalls, messages[0].toolCalls)
  assert.equal(chunks.flat().filter(m => m.toolCalls).length, 1)
  for (const chunk of chunks) {
    assert.ok(summaryPromptTokens(summaryRequest(chunk, true)) + 2500 + 512 <= 10000)
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk.at(-1).content))
  }
})
test('rejects metadata too large for a model rather than discarding it', () => {
  assert.throws(() => splitSummarySources([{ role: 'assistant', content: '', toolCalls: [{ id: 'x', name: 'read', arguments: { value: 'x'.repeat(100000) } }] }], 8000), /не помещаются/)
})
test('legacy token limits are dropped (ARCH7 7.1) while request/time guards remain', () => {
  const settings = resolveTokenEconomy({ summaryOutputTokens: 1000, maxInputTokens: 20000, maxOutputTokens: 3000, maxRequests: 4, timeoutSeconds: 120 })
  assert.deepEqual(['summaryOutputTokens', 'maxInputTokens', 'maxOutputTokens'].filter(key => key in settings), [])
  assert.equal(settings.maxRequests, 4)
  assert.equal(settings.timeoutSeconds, 120)
})
test('prompt prioritizes continuity, reasons, failed attempts, evidence and next steps', () => {
  for (const word of ['следующему агенту', 'критерии готовности', 'причинами', 'отвергнутые', 'результаты', 'следующий шаг', 'не повторяли']) assert.ok(SUMMARY_INSTRUCTION.includes(word))
  const result = parseHistorySummary(JSON.stringify({ ...empty, decisions: [{ text: 'Использовать общий сервис', sources: ['s1'], status: 'unknown' }], pending: [{ text: 'Проверить worker', sources: ['s1'], status: 'unknown' }] }), ['s1'])
  assert.deepEqual(summaryNote([result]), { decisions: ['Использовать общий сервис'], currentStep: 'Проверить worker', openQuestions: ['Проверить worker'] })
})
