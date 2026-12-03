import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { hostname } from 'node:os'
import { getHubHome } from '../cache-dir'

export interface EconomySummary {
  workingSetText?: string
  automatic?: boolean
  id: string
  sourceIds: string[]
  content: string
  model: string
  createdAt: number
  inputTokens: number
  outputTokens: number
  sourceTokens: number
  profileRevision: number
}
export interface EconomyMetrics {
  workerInputTokens?: number
  workerOutputTokens?: number
  estimatedSavedInputTokens?: number
  configuredSummaryCost?: number
  unknownCostRequests?: number
  before: number
  afterRules: number
  afterSummary: number
  requests: number
  inputTokens: number
  outputTokens: number
  estimatedFailedInputTokens: number
  failures: number
  cacheHits: number
  preparationMs: number
  status: string
  updatedAt: number
}
export interface EconomyPreparation {
  key: string
  attemptId: string
  ownerId: string
  ownerPid?: number
  ownerHost?: string
  deadlineAt?: number
  status: 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
  startedAt: number
  updatedAt: number
  summaryIds: string[]
  acknowledgedAt?: number
}
const ownerKey = Symbol.for('mcp-hub.economy-owner')
const owners = globalThis as typeof globalThis & Record<symbol, string | undefined>
// Route bundles and HMR can evaluate this module more than once in one process.
const ownerId = owners[ownerKey] ??= crypto.randomUUID()
const ownerHost = hostname()
function ownerStopped(state: EconomyPreparation): boolean {
  if (state.ownerId === ownerId) return false
  if (state.ownerHost === ownerHost && Number.isSafeInteger(state.ownerPid) && state.ownerPid! > 0) {
    try { process.kill(state.ownerPid!, 0); return false }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
  }
  // Legacy records and other hosts cannot be declared dead from a random ID.
  return Date.now() > (state.deadlineAt ?? state.startedAt + 180_000) + 30_000
}
function dir(chatId: string) {
  if (!/^[a-z0-9_-]+$/i.test(chatId)) throw new Error('Некорректный чат')
  return path.join(getHubHome(), 'agent', 'economy', chatId)
}
export function economyHash(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
function write(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), {recursive:true})
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  try { fs.writeFileSync(tmp, JSON.stringify(value)); fs.renameSync(tmp,file) }
  finally { fs.rmSync(tmp,{force:true}) }
}
export function readSummary(chatId: string, id: string): EconomySummary | null {
  if (!/^[a-f0-9]{64}$/.test(id)) return null
  try {
    const file = path.join(dir(chatId), `${id}.json`)
    const value = JSON.parse(fs.readFileSync(file,'utf8')) as EconomySummary
    return value.id === id && typeof value.content === 'string' && value.content.length > 0 &&
      Array.isArray(value.sourceIds) && value.sourceIds.length > 0 && value.sourceIds.every((source) => typeof source === 'string' && /^[a-f0-9]{8,64}$/.test(source)) &&
      Number.isFinite(value.sourceTokens) && value.sourceTokens > 0 && Number.isSafeInteger(value.profileRevision) ? value : null
  } catch { return readManualCompaction(chatId)?.summaries.find(s=>s.id===id) ?? null }
}
export function saveSummary(chatId: string, summary: EconomySummary) {
  write(path.join(dir(chatId), `${summary.id}.json`), summary)

}
export function readEconomyMetrics(chatId: string): EconomyMetrics | null {
  try { return JSON.parse(fs.readFileSync(path.join(dir(chatId),'metrics.json'),'utf8')) } catch { return null }
}
export function saveEconomyMetrics(chatId: string, metrics: EconomyMetrics) { write(path.join(dir(chatId),'metrics.json'), metrics) }
function preparationFile(chatId: string) { return path.join(dir(chatId), 'preparation.json') }
export function readEconomyPreparation(chatId: string): EconomyPreparation | null {
  try {
    const file = preparationFile(chatId)
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as EconomyPreparation
    if (!/^[a-f0-9]{64}$/.test(state.key) || !/^[a-f0-9-]{36}$/.test(state.attemptId) || !Array.isArray(state.summaryIds)) return null
    if (state.status === 'running' && ownerStopped(state)) {
      const interrupted: EconomyPreparation = { ...state, status: 'interrupted', updatedAt: Date.now() }
      try { write(file, interrupted) } catch { /* Read-only recovery still reports the interruption. */ }
      return interrupted
    }
    return state
  } catch { return null }
}
export function beginEconomyPreparation(chatId: string, key: string, timeoutMs = 180_000): string {
  const attemptId = crypto.randomUUID()
  const now = Date.now()
  write(preparationFile(chatId), { key, attemptId, ownerId, ownerPid: process.pid, ownerHost, deadlineAt: now + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 180_000), status: 'running', startedAt: now, updatedAt: now, summaryIds: [] } satisfies EconomyPreparation)
  return attemptId
}
export function finishEconomyPreparation(chatId: string, attemptId: string, status: 'completed' | 'cancelled' | 'failed', summaryIds: string[] = []): void {
  const current = readEconomyPreparation(chatId)
  if (!current || current.attemptId !== attemptId || current.status !== 'running') return
  write(preparationFile(chatId), { ...current, status, updatedAt: Date.now(), summaryIds })
}
export function acknowledgeEconomyInterruption(chatId:string) {
  const state=readEconomyPreparation(chatId)
  if(state?.status==='interrupted' && !state.acknowledgedAt)write(preparationFile(chatId),{...state,acknowledgedAt:Date.now()})
}
export function removeEconomyData(chatId: string) { fs.rmSync(dir(chatId),{recursive:true,force:true}) }
export function economyTotals() {
  const totals = {workerInputTokens:0,workerOutputTokens:0,estimatedSavedInputTokens:0,configuredSummaryCost:0,unknownCostRequests:0,requests:0,inputTokens:0,outputTokens:0,estimatedFailedInputTokens:0,failures:0,cacheHits:0,preparationMs:0}
  const root = path.join(getHubHome(),'agent','economy')
  if (!fs.existsSync(root)) return totals
  for (const name of fs.readdirSync(root)) {
    if (!/^[a-z0-9_-]+$/i.test(name)) continue
    const value = readEconomyMetrics(name)
    if (value) for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += value[key] || 0
  }
  return totals
}
export function removeSummary(chatId:string,id:string) {
  if(!/^[a-f0-9]{64}$/.test(id))throw new Error('Некорректный идентификатор сводки')
  fs.rmSync(path.join(dir(chatId),`${id}.json`),{force:true})
  const manual=readManualCompaction(chatId)
  if(manual?.summaries.some(s=>s.id===id))saveManualCompaction(chatId,{...manual,historyRevision:undefined,summaries:manual.summaries.filter(s=>s.id!==id)})
}

/** Explicit compaction is durable, independent of the automatic-summary cache. */
export interface ManualCompaction { scope: string; summaries: EconomySummary[]; restoredSourceIds?: string[]; historyRevision?: string }
export function readManualCompaction(chatId: string): ManualCompaction | null {
  try {
    const file=path.join(dir(chatId),'manual-compaction.json')
    const value=JSON.parse(fs.readFileSync(file,'utf8')) as ManualCompaction
    return typeof value.scope==='string' && Array.isArray(value.summaries) ? value : null
  } catch { return null }
}
export function saveManualCompaction(chatId:string,value:ManualCompaction) {
  write(path.join(dir(chatId),'manual-compaction.json'),value)
}
