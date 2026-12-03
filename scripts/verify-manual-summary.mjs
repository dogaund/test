import './verify-history-summary.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
const root = fileURLToPath(new URL('..', import.meta.url))
const loadTypeScript = createRequire(import.meta.url)
const load = file => loadTypeScript(path.join(root, 'lib/mcp-hub', file))
const { planManualSummary, generateCumulativeSummary } = load('agent/manual-summary.ts')
const { applyManualCompaction, compactionScope, manualCompactionDisplay } = load('agent/manual-compaction.ts')
const store = load('agent/token-economy-store.ts')
const { sourceId, replaceGroup, summaryEligible } = load('agent/summary-selection.ts')
const { resolveTokenEconomy } = load('agent/token-economy-settings.ts')
const { estimateTextTokens } = load('agent/token-estimate.ts')
const { SummaryFormatError } = load('history-summary.ts')
const empty = { goal: [], constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] }
const complete = (text = 'Сохранить исходные требования') => ({ text: JSON.stringify({ ...empty, goal: [{ text, sources: ['s1'], status: 'unknown' }] }), toolCalls: [], finishReason: 'stop', usage: { inputTokens: 100, outputTokens: 50 }, timing: { ttftMs: null, genMs: null } })
const options = overrides => ({ messages: [{ role: 'user', content: 'NEW_SOURCE '.repeat(800) }], previous: [{ role: 'user', content: 'PREVIOUS_SUMMARY' }], contextTokens: 32000, signal: new AbortController().signal, generate: async () => ({ completion: complete(), model: 'test' }), ...overrides })

// Exercise the exact production method without loading unrelated native/database packages.
const sessionSource = ts.createSourceFile('session.ts', fs.readFileSync(path.join(root, 'lib/mcp-hub/agent/session.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
const sessionClass = sessionSource.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'AgentSessionService')
const method = sessionClass.members.find(node => node.name?.getText(sessionSource) === 'compactContext').getText(sessionSource)
const tokenSource = ts.createSourceFile('token-economy.ts', fs.readFileSync(path.join(root, 'lib/mcp-hub/agent/token-economy.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
const tokenDeclarations = tokenSource.statements.filter(node =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'messageTokens' ||
  ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => ['messagesTokens', 'newEconomyBudget'].includes(declaration.name.getText(tokenSource))))
  .map(node => node.getText(tokenSource).replace(/^export\s+/, '')).join('\n')
const code = ts.transpileModule(`${tokenDeclarations}\nclass ExtractedSession { ${method} }\nexports.Session = ExtractedSession`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

function harness(t) {
  const previousHome = process.env.MCP_HUB_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-summary-'))
  process.env.MCP_HUB_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.MCP_HUB_HOME
    else process.env.MCP_HUB_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  })
  const chat = { id: 'rolling_test', projectId: 'project', tokenEconomy: false, messages: [] }
  const config = { tokenEconomy: { keepExchanges: 2, maxRequests: 10, timeoutSeconds: 10 } }
  const project = { settings: { poolMode: 'worker' } }
  const calls = []
  const model = { contextTokens: 32000, maxOutputTokens: 8000, requestTimeoutMs: 1000 }
  let acquired = 0
  const fixture = { chat, calls, model, config, complete: async () => complete(`Сводка ${calls.length}: сохранить требования`), acquired: () => acquired }
  const sandbox = { exports: {}, AbortController, AbortSignal, Map, Set, Date, Math, Error, estimateTextTokens, resolveTokenEconomy,
    ...store, applyManualCompaction, compactionScope, planManualSummary, generateCumulativeSummary, sourceId, replaceGroup, SummaryFormatError,
    getChat: () => chat, getProject: () => project, readSettings: () => config,
    DELEGATE_TOOL_ALIASES: new Set(), requestBlocks: () => [], identifyRequestBlocks: value => value, applyRequestExclusions: value => value,
    applyRequestEdits: messages => ({ messages }), recordRequest: () => {},
    setChatTokenEconomy: (_, enabled, pins) => { chat.tokenEconomy = enabled; chat.economyPins = pins },
    visionTokensFor: () => assert.fail('Image contents must not be summarized'), imageDimsFromBase64: () => null,
  }
  vm.runInNewContext(code, sandbox)
  fixture.raw = () => [{ role: 'system', content: 'System' }, ...chat.messages.map((message, index) => {
    const id = store.economyHash({ origin: store.economyHash({ ...message, at: undefined, index }), part: 0 })
    return { role: message.role, content: message.text, economySource: id, economyPinned: chat.economyPins?.includes(id) }
  })]
  fixture.session = () => {
    const service = new sandbox.exports.Session()
    service.runs = new Map(); service.compactions = new Map()
    service.toolsForTurn = () => []
    service.buildMessages = () => fixture.raw()
    service.deps = {
      previewModel: () => model,
      acquire: () => { acquired++; return { ...model, providerId: 'fake', model: 'test', success() {}, failure() {}, client: {
        complete: async request => { calls.push(request.messages); return fixture.complete(request) },
      } } },
    }
    return service
  }
  fixture.append = (from, count) => {
    for (let i = from; i < from + count; i++) chat.messages.push(
      { role: 'user', text: `TASK_${i}_ORIGINAL ` + 'требование '.repeat(500), at: chat.messages.length + 1 },
      { role: 'assistant', text: `RESULT_${i}_ORIGINAL ` + 'результат '.repeat(500), at: chat.messages.length + 2 })
  }
  fixture.compact = (signal = new AbortController().signal) => fixture.session().compactContext(chat.id, signal)
  fixture.saved = () => store.readManualCompaction(chat.id)
  fixture.append(1, 4)
  return fixture
}

test('repeated click and a fresh service after restart return актуально without model acquisition', async t => {
  const h = harness(t)
  await h.compact()
  assert.equal(h.calls.length, 1)
  const saved = h.saved()
  assert.equal(saved.historyRevision, store.economyHash(h.chat.messages))
  assert.equal(saved.summaries.length, 1)
  const result = await h.compact()
  assert.match(result.message, /Сжатие актуально/)
  assert.equal(result.inputTokens + result.outputTokens, 0)
  assert.equal(h.acquired(), 1)
  assert.deepEqual(h.saved(), saved)
})
test('folds the old summary and newly eligible exchanges into exactly one durable summary', async t => {
  const h = harness(t)
  await h.compact()
  const first = h.saved().summaries[0]
  h.append(5, 2)
  const result = await h.compact()
  assert.equal(h.calls.length, 2)
  const input = JSON.parse(h.calls[1][1].content).map(source => source.text).join('\n')
  assert.ok(input.includes(first.content))
  assert.ok(input.includes('TASK_3_ORIGINAL') && input.includes('TASK_4_ORIGINAL'))
  for (const marker of ['TASK_1_ORIGINAL', 'TASK_2_ORIGINAL', 'TASK_5_ORIGINAL', 'TASK_6_ORIGINAL']) assert.ok(!input.includes(marker))
  const saved = h.saved()
  assert.equal(saved.summaries.length, 1)
  assert.notEqual(saved.summaries[0].id, first.id)
  assert.equal(saved.summaries[0].sourceIds.length, 8)
  for (const id of first.sourceIds) assert.ok(saved.summaries[0].sourceIds.includes(id))
  const raw = h.raw(), applied = applyManualCompaction(h.chat, raw)
  assert.equal(applied.filter(message => message.economySummary).length, 1)
  assert.deepEqual(applied.slice(2), raw.slice(9))
  assert.deepEqual(manualCompactionDisplay(h.chat)[0].indices, [0, 1, 2, 3, 4, 5, 6, 7])
  assert.equal(applied[1].economyOriginals.length, 8)
  assert.ok(result.after < result.before)
  assert.match((await h.compact()).message, /Сжатие актуально/)
  assert.equal(h.calls.length, 2)
})
test('new exchanges still in the retained tail do not cause a summary-only model request', async t => {
  const h = harness(t)
  h.chat.messages.splice(4)
  await h.compact()
  const saved = h.saved()
  h.append(3, 1)
  assert.match((await h.compact()).message, /сохраняемый дословно хвост/)
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.saved(), saved)
})
test('quota failure preserves the previous summary and every original message', async t => {
  const h = harness(t)
  await h.compact(); h.append(5, 2)
  const saved = h.saved(), transcript = JSON.stringify(h.chat.messages)
  h.complete = async () => { throw Object.assign(new Error('quota'), { status: 429 }) }
  await assert.rejects(h.compact(), /quota/)
  assert.deepEqual(h.saved(), saved)
  assert.equal(JSON.stringify(h.chat.messages), transcript)
  assert.equal(store.readEconomyPreparation(h.chat.id).status, 'failed')
})
test('cancellation and late completion cannot replace the old summary', async t => {
  const h = harness(t)
  await h.compact(); h.append(5, 2)
  const saved = h.saved(), abort = new AbortController()
  let finish, started
  const ready = new Promise(resolve => { started = resolve })
  h.complete = () => new Promise(resolve => { finish = resolve; started() })
  const work = h.compact(abort.signal)
  await ready; abort.abort()
  await assert.rejects(work)
  finish(complete('LATE_RESULT')); await Promise.resolve()
  assert.deepEqual(h.saved(), saved)
  assert.equal(store.readEconomyPreparation(h.chat.id).status, 'cancelled')
})
test('history edits during generation invalidate the candidate without deleting the old summary', async t => {
  const h = harness(t)
  await h.compact(); h.append(5, 2)
  const saved = h.saved()
  h.complete = async () => { h.chat.messages[0].text += ' EDITED'; return complete() }
  await assert.rejects(h.compact(), /история изменились/)
  assert.deepEqual(h.saved(), saved)
})
test('restoring a summary while a request is in flight invalidates the candidate', async t => {
  const h = harness(t)
  await h.compact(); h.append(5, 2)
  h.complete = async () => { store.saveManualCompaction(h.chat.id, { scope: compactionScope(h.chat), summaries: [] }); return complete() }
  await assert.rejects(h.compact(), /история изменились/)
  assert.equal(h.saved().summaries.length, 0)
})
test('legacy multiple summaries are merged without sending their original sources', () => {
  const profile = resolveTokenEconomy({ keepExchanges: 2 })
  const saved = { scope: 'scope', summaries: ['a', 'b'].map(id => ({ id, sourceIds: [id + '_original'], content: id + '_summary', sourceTokens: 100 })) }
  const messages = [...saved.summaries.map(summary => ({ role: 'user', content: summary.content, economySummary: summary.id, economyManual: true, economyPinned: true })),
    ...['old', 'tail1', 'tail2'].map(content => ({ role: 'user', content }))]
  const plan = planManualSummary({ messages, saved, scope: 'scope', historyRevision: 'revision', profile, pins: [] })
  assert.equal(plan.previousMessages.length, 2)
  assert.deepEqual(plan.sources.map(message => message.content), ['old'])
  assert.deepEqual(plan.sourceIds.slice(0, 2), ['a_original', 'b_original'])
})
test('pinned messages, images and entire tool batches remain outside the new summary', () => {
  const profile = resolveTokenEconomy({ keepExchanges: 2 })
  const messages = [{ role: 'user', content: 'old' },
    { role: 'assistant', content: 'call', toolCalls: [{ id: 'call', name: 'read', arguments: {} }] },
    { role: 'tool', content: 'protected result', toolCallId: 'call', economyPinned: true },
    { role: 'user', content: 'photo', images: [{ data: 'image' }] },
    { role: 'user', content: 'tail1' }, { role: 'user', content: 'tail2' }]
  const allowed = summaryEligible(messages, profile, [], true)
  assert.deepEqual(messages.filter((_, index) => allowed[index]).map(message => message.content), ['old'])
})
test('incomplete tool batches protect their complete exchange from summarization', () => {
  const messages = [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'pending', toolCalls: [{ id: 'pending', name: 'read', arguments: {} }] },
    { role: 'user', content: 'tail1' }, { role: 'user', content: 'tail2' }]
  assert.ok(!summaryEligible(messages, resolveTokenEconomy({ keepExchanges: 2 }), [], true).some(Boolean))
})
test('large sources fold each intermediate result into the next request and retain all new bytes', async () => {
  const newText = 'NEW_EVIDENCE 😀 '.repeat(7000)
  let calls = 0, received = ''
  const result = await generateCumulativeSummary(options({ messages: [{ role: 'user', content: newText }], contextTokens: 10000, generate: async input => {
    const sources = JSON.parse(input[1].content)
    if (calls > 0) assert.ok(sources[0].text.includes(`INTERMEDIATE_${calls}`))
    for (const source of sources.slice(1)) received += source.text
    calls++
    return { completion: complete(`INTERMEDIATE_${calls}`), model: 'test' }
  } }))
  assert.ok(calls > 1)
  assert.equal(received, newText)
  assert.match(result.summary.content, new RegExp(`INTERMEDIATE_${calls}`))
})
test('request budget exhaustion cannot persist a partial cumulative summary', async t => {
  const h = harness(t)
  await h.compact(); h.append(5, 2)
  const saved = h.saved()
  h.chat.messages[4].text += ' LARGE_NEW_SOURCE '.repeat(20000)
  h.config.tokenEconomy.maxRequests = 1
  await assert.rejects(h.compact(), /лимит запросов/)
  assert.deepEqual(h.saved(), saved)
})
test('no new completed sources never invokes the provider to rewrite only an old summary', async () => {
  let called = false
  await assert.rejects(generateCumulativeSummary(options({ messages: [], generate: async () => { called = true; return { completion: complete() } } })), /Нет новой завершённой истории/)
  assert.equal(called, false)
})
