import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getHubHome } from '../cache-dir'

export interface ContextEvent {
  id: string
  at: number
  reason: string
  engine: string
  before: number
  after: number
  cost: number | null
  stages: string[]
  inputTransformations?: Array<Record<string, unknown>>
  appliedEdits?: Array<Record<string, unknown>>
  prefixRewriteTokens?: number
  compactionCost?: number
  compactionSaved?: number
  savedIterations?: number
  rereadAfterCompaction?: number
  recallMiss?: number
}
const SAVED_WINDOW_ITERATIONS = 10
export type ContextCounter = 'rereadAfterCompaction' | 'recallMiss'
export interface ContextLedger {
  events: ContextEvent[]
  grossSavings: number
  compactionCost: number
  cacheRewriteCost: number
  unknownCostOperations: number
  pendingRewrite: boolean
}
const queues = new Map<string, Promise<unknown>>()
const deleted = new Set<string>()
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
export function invalidateContextJournal(chatId: string): void {
  deleted.add(file(chatId))
}
function validateLedger(value: unknown): ContextLedger {
  if (!value || typeof value !== 'object') throw new Error('Повреждён журнал сжатий')
  const ledger = value as ContextLedger
  if (!Array.isArray(ledger.events) || !['grossSavings', 'compactionCost', 'cacheRewriteCost', 'unknownCostOperations'].every(key => nonnegative(ledger[key as keyof ContextLedger])) || !Number.isSafeInteger(ledger.unknownCostOperations) || typeof ledger.pendingRewrite !== 'boolean') throw new Error('Повреждён журнал сжатий')
  for (const event of ledger.events) {
    if (!event || typeof event.id !== 'string' || !nonnegative(event.at) || !nonnegative(event.before) || !nonnegative(event.after) || !(event.cost === null || nonnegative(event.cost)) || typeof event.reason !== 'string' || typeof event.engine !== 'string' || !Array.isArray(event.stages) || !event.stages.every(stage => typeof stage === 'string')) throw new Error('Повреждена запись журнала сжатий')
  }
  return { ...ledger, events: ledger.events.slice(-200) }
}
const empty = (): ContextLedger => ({ events: [], grossSavings: 0, compactionCost: 0, cacheRewriteCost: 0, unknownCostOperations: 0, pendingRewrite: false })
function file(chatId: string) {
  if (!/^[\w-]+$/.test(chatId)) throw new Error('Некорректный чат')
  return path.join(getHubHome(), 'agent', 'context', chatId, 'journal.json')
}
async function read(chatId: string): Promise<ContextLedger> {
  try { return validateLedger(JSON.parse(await fs.readFile(file(chatId), 'utf8'))) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty(); throw error }
}
async function update(chatId: string, mutate: (ledger: ContextLedger) => void): Promise<void> {
  const target = file(chatId)
  const operation = (queues.get(chatId) ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (deleted.has(target)) return
    const ledger = await read(chatId)
    if (deleted.has(target)) return
    mutate(ledger)
    validateLedger(ledger)
    const temporary = `${target}.${randomUUID()}.tmp`
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    try {
      if (deleted.has(target)) return
      await fs.writeFile(temporary, JSON.stringify(ledger), { mode: 0o600 })
      if (deleted.has(target)) return
      await fs.rename(temporary, target)
    } finally {
      await fs.rm(temporary, { force: true })
      if (deleted.has(target)) await fs.rm(path.dirname(target), { recursive: true, force: true })
    }
  })
  queues.set(chatId, operation)
  try { await operation } finally { if (queues.get(chatId) === operation) queues.delete(chatId) }
}
export async function recordContextEvent(chatId: string, event: Omit<ContextEvent, 'id' | 'at'>): Promise<void> {
  await update(chatId, ledger => {
    ledger.events = [...ledger.events.slice(-199), { ...event, id: randomUUID(), at: Date.now() }]
    if (event.cost === null) ledger.unknownCostOperations++
    else ledger.compactionCost += event.cost
    if (event.after < event.before) ledger.pendingRewrite = true
  })
}
export async function bumpContextCounter(chatId: string, key: ContextCounter): Promise<void> {
  await update(chatId, ledger => {
    const event = ledger.events.at(-1)
    if (event) event[key] = (event[key] ?? 0) + 1
  })
}
export async function recordProviderContextEffects(chatId:string,completion:import('../delegate/llm-client').WorkerCompletion,before:number):Promise<void> {
  const inputTransformations=completion.inputTransformations??[], appliedEdits=completion.contextManagement?.appliedEdits??[]
  if(!inputTransformations.length && !appliedEdits.length)return
  const cleared=appliedEdits.reduce((sum,edit)=>sum+(typeof edit.cleared_input_tokens==='number' && edit.cleared_input_tokens>0 ? edit.cleared_input_tokens : 0),0)
  await recordContextEvent(chatId,{reason:'provider edits',engine:'Anthropic',before,after:Math.max(0,before-cleared),cost:0,stages:[...(inputTransformations.length?['thinking-dropped']:[]),...(appliedEdits.length?['provider-clearing']:[])],inputTransformations,appliedEdits})
}
export async function recordContextUsage(chatId: string, usage: { prefixRewriteTokens?: number; savedTokens: number; cacheWriteTokens: number; cacheReadPrice?: number; cacheWritePrice?: number; cacheWriteCost?: number | null }): Promise<void> {
  if (!nonnegative(usage.savedTokens) || !nonnegative(usage.cacheWriteTokens) || usage.cacheReadPrice !== undefined && !nonnegative(usage.cacheReadPrice) || usage.cacheWritePrice !== undefined && !nonnegative(usage.cacheWritePrice) || usage.cacheWriteCost != null && !nonnegative(usage.cacheWriteCost)) throw new Error('Некорректная стоимость контекста')
  await update(chatId, ledger => {
    const event = ledger.events.at(-1)
    if (usage.savedTokens > 0) {
      if (usage.cacheReadPrice === undefined) ledger.unknownCostOperations++
      else {
        const saved = usage.savedTokens * usage.cacheReadPrice / 1e6
        ledger.grossSavings += saved
        if (event && (event.savedIterations ?? 0) < SAVED_WINDOW_ITERATIONS) {
          event.compactionSaved = (event.compactionSaved ?? 0) + saved
          event.savedIterations = (event.savedIterations ?? 0) + 1
        }
      }
    }
    if (event && usage.prefixRewriteTokens && usage.prefixRewriteTokens > 0) event.prefixRewriteTokens = (event.prefixRewriteTokens ?? 0) + usage.prefixRewriteTokens
    if (ledger.pendingRewrite && (usage.cacheWriteTokens > 0 || usage.cacheWritePrice === 0)) {
      if (usage.cacheWriteCost === null || usage.cacheWriteCost === undefined && usage.cacheWritePrice === undefined) ledger.unknownCostOperations++
      else {
        const rewrite = usage.cacheWriteCost ?? usage.cacheWriteTokens * usage.cacheWritePrice! / 1e6
        ledger.cacheRewriteCost += rewrite
        if (event && event.cost !== null) event.compactionCost = event.cost + rewrite
      }
      ledger.pendingRewrite = false
    }
  })
}
export async function readContextLedger(chatId: string) {
  try {
    await queues.get(chatId)?.catch(() => {})
    const ledger = deleted.has(file(chatId)) ? empty() : await read(chatId)
    return { ...ledger, netSavings: ledger.unknownCostOperations || ledger.pendingRewrite ? null : ledger.grossSavings - ledger.compactionCost - ledger.cacheRewriteCost, estimate: true, currency: 'USD' as const, available: true, error: undefined as string | undefined }
  } catch {
    return { ...empty(), netSavings: null, estimate: true, currency: 'USD' as const, available: false, error: 'Журнал сжатий недоступен или повреждён; денежная оценка неизвестна.' }
  }
}
