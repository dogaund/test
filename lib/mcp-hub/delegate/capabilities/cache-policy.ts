import type { LLMProvider } from "../types"
import { learnedEntry, learn, updateCache, scopedCache, capabilityKey } from "./learned-store"
import { createHash } from "node:crypto"
import { inputCost } from "../pricing"
import { capabilityProfile } from "./profile"
import type { CacheTtl, NormalizedUsage } from "./types"
import { extendedCacheRetention, paidOpenAICache } from "./model-policy"
export function cacheTtl(provider: LLMProvider, scope?: string): CacheTtl | undefined {
  if (provider.promptCaching === false) return undefined
  if (provider.promptCaching === "5m" || provider.promptCaching === "1h") return provider.promptCaching
  const profile = capabilityProfile(provider)
  if (profile.promptCache.mode !== "explicit" && !(profile.promptCache.mode === "unknown" && provider.protocol === "anthropic")) return undefined
  const state = scopedCache(provider, scope)
  if (learnedEntry(provider).cache.support === "unsupported" || ["unsupported", "ignored"].includes(state.support) || (!scope || state.disabledUntil) && (state.disabledUntil ?? 0) > Date.now()) return undefined
  const pauses = state.window.slice(1).filter((item,index) => item.at-state.window[index].at >= 300_000 && item.at-state.window[index].at <= 3_600_000 && item.created>0 && item.read===0)
  return pauses.length >= 3 && profile.promptCache.ttlOptions?.includes("1h") ? "1h" : "5m"
}
const isOpenAIDirect = (provider: LLMProvider) => {
  if (provider.accountAuth === "chatgpt") return true
  try { return new URL(provider.baseUrl).hostname === "api.openai.com" } catch { return false }
}
/** Срок жизни кэша, который реально запрошен у провайдера, в секундах. Явный capabilities.cacheTtlSeconds проверяется вызывающим кодом раньше. */
export function effectiveCacheTtlSeconds(provider: LLMProvider, scope?: string): number {
  if (provider.protocol === "anthropic") return cacheTtl(provider, scope) === "1h" ? 3600 : 300
  if (!isOpenAIDirect(provider) || provider.promptCaching === false) return 300
  const profile = capabilityProfile(provider)
  if (paidOpenAICache(provider)) return profile.promptCache.responsesTtl === "12h" ? 43200 : 1800
  // Расширенное хранение держит префикс дольше часа, но точный срок не гарантирован: берём консервативные 30 минут.
  return profile.promptCache.retention !== "in_memory" && extendedCacheRetention(provider.model) ? 1800 : 300
}
export function containsField(value: unknown, field: string): boolean {
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some(item => containsField(item, field))
  return Object.prototype.hasOwnProperty.call(value, field) || Object.values(value).some(item => containsField(item, field))
}
export function removeField(value: unknown, field: string): boolean {
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) return value.reduce((changed, item) => removeField(item, field) || changed, false)
  const raw = value as Record<string, unknown>
  let changed = Object.prototype.hasOwnProperty.call(raw, field)
  if (changed) delete raw[field]
  for (const item of Object.values(raw)) changed = removeField(item, field) || changed
  return changed
}
// Меньше число: точка снимается раньше. Последний блок и граница прошлого запроса дают чтение растущей истории.
const CACHE_PRIORITY = { foreign: 0, tools: 1, compaction: 2, system: 3, previousBoundary: 4, lastBlock: 5 } as const
type Slot = { owner: Record<string, unknown>; priority: number }
export function enforceBreakpointLimit(slots: Slot[], limit = 4): void {
  const sorted = [...slots].sort((a, b) => a.priority - b.priority)
  while (sorted.length > limit) delete sorted.shift()!.owner.cache_control
}
function collectForeign(value: unknown, slots: Map<Record<string, unknown>, number>): void {
  if (!value || typeof value !== "object") return
  if (Array.isArray(value)) { for (const item of value) collectForeign(item, slots); return }
  const raw = value as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(raw, "cache_control")) slots.set(raw, CACHE_PRIORITY.foreign)
  for (const item of Object.values(raw)) collectForeign(item, slots)
}
const previousBoundaries = new Map<string, { count: number; hash: string }>()
export function applyCacheMarkers(body: Record<string, unknown>, provider: LLMProvider, scope?: string, options: { markCompaction?: boolean } = {}): void {
  const ttl = cacheTtl(provider, scope)
  if (!ttl) return
  const cache = ttl === "1h" ? { type: "ephemeral", ttl } : { type: "ephemeral" }
  const slots = new Map<Record<string, unknown>, number>()
  collectForeign(body.system, slots); collectForeign(body.tools, slots); collectForeign(body.messages, slots)
  // Верхнеуровневый cache_control (автоматическое кэширование) тоже занимает один из 4 слотов.
  if (Object.prototype.hasOwnProperty.call(body, "cache_control")) slots.set(body, CACHE_PRIORITY.foreign)
  const mark = (owner: Record<string, unknown>, priority: number) => { owner.cache_control = cache; slots.set(owner, Math.max(priority, slots.get(owner) ?? 0)) }
  const finish = () => enforceBreakpointLimit([...slots].map(([owner, priority]) => ({ owner, priority })))
  let systemMarked = false
  if (typeof body.system === "string" && body.system) { const block = { type: "text", text: body.system }; body.system = [block]; mark(block, CACHE_PRIORITY.system); systemMarked = true }
  else if (Array.isArray(body.system) && body.system.some(block => block && typeof block === "object" && "cache_control" in block)) systemMarked = true
  const messages = body.messages as Array<Record<string, unknown>> | undefined
  const tools = body.tools as Array<Record<string, unknown>> | undefined
  if (provider.protocol !== "anthropic") {
    const system = messages?.find(message => message.role === "system")
    if (system && typeof system.content === "string" && system.content) { const block = { type: "text", text: system.content }; system.content = [block]; mark(block, CACHE_PRIORITY.system); systemMarked = true }
  }
  // Префикс кэша идёт tools → system → messages: точка на system уже покрывает tools.
  const lastLoadedTool = tools?.findLast(tool => tool.defer_loading !== true)
  if (lastLoadedTool && !systemMarked) mark(lastLoadedTool, CACHE_PRIORITY.tools)
  if (!messages?.length) return finish()
  for(const message of messages) if(typeof message.content==='string' && message.content) message.content=[{type:'text',text:message.content}]
  const key = scope ? capabilityKey(provider)+":"+scope : undefined
  const blocks = messages.filter(message=>message.role!=="system").flatMap(message => Array.isArray(message.content) ? message.content : []) as Array<Record<string,unknown>>
  const previous = key ? previousBoundaries.get(key) : undefined
  const hash = (items: Array<Record<string,unknown>>) => createHash("sha256").update(JSON.stringify(items, (field,value)=>field==="cache_control" ? undefined : value)).digest("hex")
  if (options.markCompaction) {
    const compaction = blocks.findLast(block => block?.type === "compaction")
    if (compaction) mark(compaction, CACHE_PRIORITY.compaction)
  }
  if(previous && previous.count<=blocks.length && hash(blocks.slice(0,previous.count))===previous.hash) {
    const boundary=blocks.slice(0,previous.count).reverse().find(block=>!["thinking","redacted_thinking"].includes(String(block.type)) && (block.type!=="text" || !!block.text))
    if(boundary)mark(boundary,CACHE_PRIORITY.previousBoundary)
  }
  const lastMessage = messages.at(-1)!
  if (typeof lastMessage.content === "string" && lastMessage.content) lastMessage.content = [{ type: "text", text: lastMessage.content }]
  const content = lastMessage.content
  if (Array.isArray(content)) {
    const last = [...content].reverse().find(block => block && typeof block === "object" && block.type !== "thinking" && block.type !== "redacted_thinking" && (block.type !== "text" || typeof block.text === "string" && block.text.length > 0))
    if (last) mark(last, CACHE_PRIORITY.lastBlock)
  }
  finish()
  if(key) {
    const all=messages.filter(message=>message.role!=="system").flatMap(message=>Array.isArray(message.content)?message.content:[]) as Array<Record<string,unknown>>
    previousBoundaries.delete(key)
    previousBoundaries.set(key,{count:all.length,hash:hash(all)})
    if(previousBoundaries.size>1000)previousBoundaries.delete(previousBoundaries.keys().next().value!)
  }
}
export function observeCache(provider: LLMProvider, usage: NormalizedUsage, marked: boolean, pricing: { inputPer1M: number; cacheReadPer1M?: number; cacheWritePer1M?: number; cacheReadMultiplier?: number; cacheWriteMultiplier?: number }, prefixTokens: number, scope?: string, startedAt?: number): void {
  const manual = provider.promptCaching === false || provider.promptCaching === "5m" || provider.promptCaching === "1h"
  const profile = capabilityProfile(provider), now = Date.now()
  if (usage.observedCacheFields && !manual) learn(provider, "promptCache.mode", marked ? "explicit" : "automatic", "usage")
  if (manual || profile.promptCache.mode === "none") return
  const state = structuredClone(scopedCache(provider, scope))
  if ((marked || usage.observedCacheFields) && state.support !== "supported") { state.support = "supported"; state.checkedAt = now }
  const base = pricing.inputPer1M, readRate = pricing.cacheReadPer1M ?? base * (pricing.cacheReadMultiplier ?? 1)
  const writeCost = inputCost({...usage,uncachedInputTokens:0,cacheReadInputTokens:0},{...pricing,outputPer1M:0})
  const saved = usage.cacheReadInputTokens * (base - readRate) / 1e6, overpaid = Math.max(0,writeCost-usage.cacheCreationInputTokens*base/1e6)
  state.window = [...state.window, { prefixTokens, read: usage.cacheReadInputTokens, created: usage.cacheCreationInputTokens, at: startedAt ?? now, saved, overpaid }].slice(-30)
  if (!state.dayStartedAt || now - state.dayStartedAt >= 24 * 60 * 60 * 1000) { state.dayStartedAt = now; state.saved24h = 0; state.overpaid24h = 0 }
  state.saved24h = (state.saved24h ?? 0) + saved; state.overpaid24h = (state.overpaid24h ?? 0) + overpaid
  // Оценка токенов неточна: вердикт ignored только по запросам с двойным запасом над минимумом.
  const eligible = state.window.filter(item => item.prefixTokens >= 2 * (profile.promptCache.minPrefixTokens ?? 1024))
  if (profile.promptCache.mode !== "automatic" && eligible.length >= 10 && eligible.every(item => item.read === 0 && item.created === 0)) {
    state.support = "ignored"; state.checkedAt = now
    if (!scope) learn(provider, "promptCache.mode", "none", "no-cache-usage")
    if (profile.source["promptCache.readMultiplier"] === "models.dev") console.info(`[caps] models.dev mismatch: ${provider.id}/${provider.model}: cache usage absent`)
  }
  if (marked && state.window.length >= 20 && state.window.reduce((sum, item) => sum + item.saved - item.overpaid, 0) < 0) state.disabledUntil = now + 6 * 60 * 60 * 1000
  updateCache(provider, state, scope)
}
export function cacheStatus(provider: LLMProvider, scope?: string) {
  const entry=learnedEntry(provider),profile=capabilityProfile(provider)
  const chats=Object.values(entry.chatCaches ?? {}).filter(state=>!state.dayStartedAt || Date.now()-state.dayStartedAt<86400_000)
  const state = scope ? scopedCache(provider,scope) : {...entry.cache,window:[...entry.cache.window,...chats.flatMap(state=>state.window)].sort((a,b)=>a.at-b.at).slice(-30),saved24h:(entry.cache.saved24h??0)+chats.reduce((sum,state)=>sum+(state.saved24h??0),0),overpaid24h:(entry.cache.overpaid24h??0)+chats.reduce((sum,state)=>sum+(state.overpaid24h??0),0)}
  const pauses = state.window.slice(1).map((item, index) => ({ gap: item.at - state.window[index].at, miss: item.created > 0 && item.read === 0 }))
  const misses = pauses.filter(item => item.miss)
  return { ...state, mode: profile.promptCache.mode, savings24h: (state.saved24h ?? 0) - (state.overpaid24h ?? 0), suggest1h: misses.length > 0 && misses.filter(item => item.gap >= 300_000 && item.gap <= 3_600_000).length > misses.length / 2 }
}
