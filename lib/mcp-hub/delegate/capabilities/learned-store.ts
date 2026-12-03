import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { getCacheDir } from "../../cache-dir"
import type { LLMProvider } from "../types"
import type { CacheProbeState, CapabilityPatch } from "./types"
const CAPABILITY_TTL_MS = 24 * 60 * 60 * 1000
export interface LearnedEntry {
  providerId: string
  fields: Record<string, { value: unknown; checkedAt: number }>
  rejected: Record<string, number>
  retries: Record<string, number>
  cache: CacheProbeState
  chatCaches?: Record<string, CacheProbeState>
}
let loadedFile = ""
let entries: Record<string, LearnedEntry> = {}
const file = () => path.join(getCacheDir(), "capabilities-learned.json")
export function capabilityKey(provider: Pick<LLMProvider, "protocol" | "baseUrl" | "model" | "id">): string {
  const url = new URL(provider.baseUrl)
  return createHash("sha256").update(`${provider.id}\0${provider.protocol}\0${url.origin}${url.pathname.replace(/\/+$/, "")}\0${provider.model}`).digest("hex")
}
function load() {
  const current = file()
  if (loadedFile === current) return
  loadedFile = current
  entries = {}
  try {
    if (existsSync(current)) {
      const raw: unknown = JSON.parse(readFileSync(current, "utf8"))
      if (raw && typeof raw === "object" && !Array.isArray(raw)) entries = raw as Record<string, LearnedEntry>
    }
  } catch { entries = {} }
}
function save() {
  try {
    const target = file()
    mkdirSync(path.dirname(target), { recursive: true })
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(entries), { mode: 0o600 })
    renameSync(temp, target)
  } catch { console.warn("[caps] Не удалось сохранить состояние возможностей") }
}
export function learnedEntry(provider: LLMProvider): LearnedEntry {
  load()
  const key = capabilityKey(provider)
  const entry = entries[key]
  if (!entry || !entry.fields || !entry.rejected || !entry.cache || !Array.isArray(entry.cache.window)) {
    const host = new URL(provider.baseUrl).hostname
    const supported = host === "api.anthropic.com" || host === "openrouter.ai" && /^(anthropic|google)\//.test(provider.model) || provider.protocol === "anthropic" && /(^|\.)(bedrock|aiplatform)\./.test(host)
    entries[key] = { providerId: provider.id, fields: {}, rejected: {}, retries: {}, cache: { support: supported ? "supported" : "unknown", checkedAt: supported ? Date.now() : 0, window: [] } }
  }
  const result = entries[key]
  result.retries ??= {}
  if (result.cache.checkedAt && Date.now() - result.cache.checkedAt >= CAPABILITY_TTL_MS) {
    result.cache = { support: "unknown", checkedAt: 0, window: [] }
  }
  if (result.cache.disabledUntil && result.cache.disabledUntil <= Date.now()) result.cache = { support: "unknown", checkedAt: 0, window: [] }
  return result
}
export function learnedPatch(provider: LLMProvider): CapabilityPatch {
  const out: Record<string, Record<string, unknown>> = {}
  for (const [key, field] of Object.entries(learnedEntry(provider).fields)) {
    if (Date.now() - field.checkedAt >= CAPABILITY_TTL_MS) continue
    const [section, name] = key.split(".")
    if (!["promptCache", "reasoning", "usage"].includes(section) || !name) continue
    ;(out[section] ??= {})[name] = field.value
  }
  return out as CapabilityPatch
}
export function learn(provider: LLMProvider, key: string, value: unknown, reason: string) {
  const entry = learnedEntry(provider), previous = entry.fields[key]?.value
  entry.fields[key] = { value, checkedAt: Date.now() }
  if (previous !== value) console.info(`[caps] ${provider.id}/${provider.model}: ${key} ${String(previous ?? "unknown")} → ${String(value)} (${reason})`)
  save()
}
export function rejectField(provider: LLMProvider, name: string) { const entry = learnedEntry(provider); entry.rejected[name] = Date.now(); save() }
export function rejectContextEdit(provider: LLMProvider, type: string) { rejectField(provider, `edit:${type}`) }
export function contextEditRejected(provider: LLMProvider, type: string): boolean { return rejectedFields(provider).includes(`edit:${type}`) }
export function rejectedFields(provider: LLMProvider): string[] { return Object.entries(learnedEntry(provider).rejected).filter(([, at]) => Date.now() - at < CAPABILITY_TTL_MS).map(([name]) => name) }
export function recordRetry(provider: LLMProvider, reason: string) { const entry = learnedEntry(provider); entry.retries[reason] = (entry.retries[reason] ?? 0) + 1; save() }
export function scopedCache(provider: LLMProvider, scope?: string): CacheProbeState {
  const entry = learnedEntry(provider)
  if (!scope) return entry.cache
  const key = createHash("sha256").update(scope).digest("hex")
  const state = (entry.chatCaches ??= {})[key]
  if (state && (!state.disabledUntil || state.disabledUntil > Date.now())) return state
  return { support: entry.cache.support === "unsupported" ? "unsupported" : "unknown", checkedAt: 0, window: [] }
}
export function updateCache(provider: LLMProvider, state: CacheProbeState, scope?: string) {
  const entry = learnedEntry(provider)
  if (scope) {
    const key = createHash("sha256").update(scope).digest("hex")
    ;(entry.chatCaches ??= {})[key] = state
    const keys = Object.keys(entry.chatCaches)
    if (keys.length > 1000) delete entry.chatCaches[keys[0]]
    save()
    return
  }
  if (entry.cache.support !== state.support) console.info(`[cache] provider ${provider.id}: ${entry.cache.support} → ${state.support}`)
  entry.cache = state
  save()
}
export function resetLearned(providerId: string) { load(); for (const [key, value] of Object.entries(entries)) if (value.providerId === providerId) delete entries[key]; save() }
