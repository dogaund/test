/**
 * Реестр метаданных моделей (снимок models.dev).
 *
 * ЗАЧЕМ. Стандарт OpenAI на `GET /models` не описывает ни размер контекста, ни
 * модальности — сервер обязан вернуть только `id`. Поэтому «Обнаружить модели»
 * физически не может узнать контекст и vision из ответа: их там нет. Именно так
 * и появлялись «Контекст?» и «vision нет».
 *
 * КАК ЭТО РЕШАЕТ opencode. Он не угадывает: метаданные берутся из внешнего
 * реестра models.dev (177 провайдеров, 5861 модель), а для моделей вне реестра
 * лимиты прописываются в конфиге руками. Здесь тот же приём: снимок реестра
 * лежит рядом (`models-registry.json`), обновляется скриптом
 * `scripts/update-models-registry.mjs`.
 *
 * ПОЧЕМУ СНИМОК, А НЕ ЖИВОЙ ЗАПРОС. Обнаружение моделей не должно зависеть от
 * доступности внешнего сайта, а тесты обязаны быть детерминированными. Снимок
 * урезан до нужных полей: 3.3 МБ → 503 КБ.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import registry from "./models-registry.json"
import bundledMetadata from "./models-registry.meta.json"
import overrides from "./models-registry-overrides.json"
import { getHubHome } from "@/lib/mcp-hub/cache-dir"

/**
 * Чем именно у модели можно управлять при размышлении. Вид РАЗНЫЙ у каждой
 * модели, поэтому набор берётся из реестра, а не хардкодится:
 *   - effort — набор уровней, и он свой у каждой модели: у gpt-oss-120b это
 *     low/medium/high, у deepseek-v4-flash — none/high/max, встречаются также
 *     minimal и xhigh;
 *   - toggle — уровней нет вообще, только «думать / не думать» (так живут все
 *     Nemotron 3);
 *   - budget_tokens — числовой бюджет токенов на размышление в диапазоне.
 * Отсутствие опций при reasoning=true означает «думает всегда, управления нет».
 */
export type ReasoningOption =
  | { type: "effort"; values: string[]; default?: string }
  | { type: "toggle"; default?: boolean }
  | { type: "budget_tokens"; min?: number; max?: number; default?: number }

export interface RegistryEntry {
  context?: number
  output?: number
  vision?: boolean
  reasoning?: boolean
  tools?: boolean
  reasoningOptions?: ReasoningOption[]
  pricing?: { inputPer1M: number; outputPer1M: number; cacheReadPer1M?: number; cacheWritePer1M?: number }
  interleaved?: boolean | { field: string }
}

interface RegistryProvider {
  name: string
  models: Record<string, RegistryEntry>
}

/**
 * Снимок + ручные оверрайды. Оверрайды (models-registry-overrides.json) — для
 * моделей, которых в models.dev ещё нет (свежие NIM-модели nvidia и т.п.);
 * данные взяты из карточек build.nvidia.com. Оверрайд имеет приоритет над
 * снимком и переживает регенерацию снимка скриптом update-models-registry.mjs.
 */
/**
 * Запись провайдера в JSON реестра/оверрайдов. Проверяется только то, что это
 * объект (как и прежде: содержимое моделей доверено файлу); служебные ключи
 * «_…» отсекаются до проверки.
 */
function isProviderRecord(value: unknown): value is RegistryProvider {
  return typeof value === "object" && value !== null
}

function mergeRegistry(
  base: Record<string, RegistryProvider>,
  extra: Readonly<Record<string, unknown>>,
  patchModels = false,
): Record<string, RegistryProvider> {
  const out: Record<string, RegistryProvider> = { ...base }
  for (const [pid, prov] of Object.entries(extra)) {
    if (pid.startsWith("_") || !isProviderRecord(prov)) continue // служебные поля (_comment, _capabilityProfiles)
    const existing = out[pid]
    const models = patchModels && existing ? Object.fromEntries(Object.entries(prov.models).map(([id, entry]) => {
      const merged = { ...existing.models[id], ...entry }
      if (entry.reasoning === false && entry.reasoningOptions === undefined) delete merged.reasoningOptions
      return [id, merged]
    })) : prov.models
    out[pid] = existing
      ? { name: existing.name, models: { ...existing.models, ...models } }
      : prov
  }
  return out
}

/**
 * Обновлённый снимок реестра (кнопка «Обновить» в настройках дашборда): лежит в
 * `.mcp-hub/models-registry.json` и перекрывает вшитый в сборку снимок — сам
 * бандл на работающем сервере не переписать. Ручные оверрайды остаются поверх
 * обновлённого снимка: они писались для моделей, которых в models.dev нет, и
 * обязаны переживать любое обновление.
 */
const PERSISTED_FILE = "models-registry.json"

interface PersistedSnapshot {
  updatedAt: string
  providers: Record<string, RegistryProvider>
}

let persistedSnapshot: PersistedSnapshot | null = null
let persistedLoaded = false

function loadPersistedSnapshot(): PersistedSnapshot | null {
  if (persistedLoaded) return persistedSnapshot
  persistedLoaded = true
  try {
    const raw = JSON.parse(readFileSync(path.join(getHubHome(), PERSISTED_FILE), "utf8")) as Record<
      string,
      unknown
    >
    const updatedAt = typeof raw._updatedAt === "string" ? raw._updatedAt : ""
    const providers: Record<string, RegistryProvider> = {}
    for (const [pid, prov] of Object.entries(raw)) {
      if (pid.startsWith("_")) continue // служебные поля (_updatedAt)
      const p = prov as { name?: unknown; models?: unknown }
      if (!p || typeof p !== "object" || !p.models || typeof p.models !== "object") continue
      providers[pid] = {
        name: typeof p.name === "string" ? p.name : pid,
        models: p.models as Record<string, RegistryEntry>,
      }
    }
    persistedSnapshot = Object.keys(providers).length > 0 ? { updatedAt, providers } : null
  } catch {
    // Нет файла или битый JSON — молча работаем на вшитом снимке.
    persistedSnapshot = null
  }
  return persistedSnapshot
}

/** Приоритет слоёв: вшитый снимок < обновлённый снимок < ручные оверрайды. */
function buildRegistry(): Record<string, RegistryProvider> {
  // Вшитый снимок — JSON без служебных ключей «_…»: копия через тот же защитник записей.
  const bundled = mergeRegistry({}, registry)
  const persisted = loadPersistedSnapshot()
  const base = persisted ? mergeRegistry(bundled, persisted.providers) : bundled
  // Manual window/vision corrections patch only their declared fields; they
  // must not erase reasoning controls supplied by the current catalogue.
  return mergeRegistry(base, overrides, true)
}

let REGISTRY = buildRegistry()

export function reloadRegistryAfterRestore(): void {
  persistedLoaded = false
  persistedSnapshot = null
  REGISTRY = buildRegistry()
}

/**
 * Наши id провайдеров не всегда совпадают с id в реестре.
 * Сверено замером: `groq` и `nvidia` совпадают точно, `glm` в реестре
 * отсутствует и живёт под `zhipuai`.
 */
const PROVIDER_ALIASES: Record<string, string[]> = {
  glm: ["zhipuai"],
  zhipu: ["zhipuai"],
  "z-ai": ["zhipuai"],
  minimax: ["minimax", "minimax-cn"],
  together: ["togetherai"],
  openai: ["openai"],
}

/** Источник значения — нужен, чтобы в UI отличать точное от согласованного. */
export type RegistrySource = "provider" | "consensus"

export interface RegistryHit extends RegistryEntry {
  source: RegistrySource
  /** Сколько провайдеров реестра участвовало (для source=consensus). */
  agreeCount?: number
}

function candidateProviderIds(providerId: string): string[] {
  const norm = providerId.trim().toLowerCase()
  const out = [norm, ...(PROVIDER_ALIASES[norm] ?? [])]
  return out.filter((id, i) => out.indexOf(id) === i)
}

/**
 * Метаданные модели из реестра.
 *
 * Сначала — ТОЧНОЕ совпадение провайдера: только оно достоверно для конкретного
 * эндпоинта.
 *
 * Если провайдера в реестре нет, берём согласие по всем, кто хостит эту модель,
 * но КОНСЕРВАТИВНО. Это не перестраховка, а вывод из замера: у
 * `openai/gpt-oss-120b` контекст по реестру разбегается от 65 536 до 131 072 (15
 * разных комбинаций на 27 провайдеров), а один провайдер вообще помечает его
 * `vision=true`, что неверно. Поэтому:
 *   - контекст и выход берём МИНИМАЛЬНЫЙ (завышение опаснее занижения: оно
 *     кончается ошибкой переполнения на живом запросе);
 *   - vision/reasoning/tools ставим только при ЕДИНОГЛАСИИ, иначе выброс одного
 *     провайдера включил бы картинки там, где их нет.
 */
export function lookupModel(providerId: string, modelId: string): RegistryHit | null {
  return lookupInMap(REGISTRY, providerId, modelId)
}

/** Общий поиск по произвольной карте реестра (снимок или онлайн-копия). */
function lookupInMap(
  map: Record<string, RegistryProvider>,
  providerId: string,
  modelId: string,
): RegistryHit | null {
  const id = modelId.trim()
  if (!id) return null

  for (const pid of candidateProviderIds(providerId)) {
    const hit = map[pid]?.models[id]
    if (hit) return { ...hit, source: "provider" }
  }

  const all: RegistryEntry[] = []
  for (const prov of Object.values(map)) {
    const m = prov.models[id]
    if (m) all.push(m)
  }
  if (all.length === 0) return null

  const ctxs = all.map((m) => m.context).filter((n): n is number => typeof n === "number" && n > 0)
  const outs = all.map((m) => m.output).filter((n): n is number => typeof n === "number" && n > 0)
  const unanimous = (pick: (m: RegistryEntry) => boolean | undefined): boolean | undefined => {
    const vals = all.map(pick)
    if (vals.every((v) => v === true)) return true
    if (vals.every((v) => v !== true)) return undefined
    return undefined
  }

  return {
    context: ctxs.length ? Math.min(...ctxs) : undefined,
    output: outs.length ? Math.min(...outs) : undefined,
    vision: unanimous((m) => m.vision),
    reasoning: unanimous((m) => m.reasoning),
    tools: unanimous((m) => m.tools),
    // reasoningOptions намеренно НЕ переносим: набор уровней зависит от того,
    // как модель поднята у конкретного провайдера (у одного effort, у другого
    // только toggle), поэтому согласие тут ничего не гарантирует. Показать
    // уровень, которого на эндпоинте нет, — значит получить 400 на живом
    // запросе; лучше не обещать управления вовсе.
    source: "consensus",
    agreeCount: all.length,
  }
}

/**
 * Онлайн-фолбэк (по просьбе оператора): если модели нет в локальном снимке
 * (вышла позже него), тянем живой реестр models.dev — тот же источник, которым
 * пользуется opencode. Кэш в памяти процесса с TTL сутки, повторные промахи не
 * бьют по сети. Ошибка сети НЕ фатальна: возвращаем null и работаем как раньше.
 * В тестах сюда не попадаем: снимок покрывает все тестовые модели.
 */
const ONLINE_URL = "https://models.dev/api.json"
const ONLINE_TTL_MS = 24 * 60 * 60 * 1000
const ONLINE_TIMEOUT_MS = 10_000
const MAX_REGISTRY_BYTES = 20 * 1024 * 1024
let lastRefreshAttempt = 0

async function readRegistryResponse(res: Response): Promise<unknown> {
  if (Number(res.headers.get("content-length")) > MAX_REGISTRY_BYTES) throw new Error("models.dev: ответ больше 20 МБ")
  if (!res.body) throw new Error("models.dev: пустой ответ")
  const reader = res.body.getReader(), chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_REGISTRY_BYTES) { await reader.cancel(); throw new Error("models.dev: ответ больше 20 МБ") }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

export function startRegistryUpdates(shouldUpdate: () => boolean): ReturnType<typeof setInterval> {
  const refresh = () => { if (shouldUpdate()) scheduleRegistryRefresh("auto") }
  refresh()
  const timer = setInterval(refresh, ONLINE_TTL_MS)
  timer.unref()
  return timer
}

export function scheduleRegistryRefresh(mode: "auto" | "snapshot-only" | "off" = "auto"): void {
  if (mode !== "auto") return
  const persistedAt = Date.parse(loadPersistedSnapshot()?.updatedAt ?? bundledMetadata.updatedAt ?? "") || 0
  if (Date.now() - Math.max(lastRefreshAttempt, persistedAt) < ONLINE_TTL_MS) return
  lastRefreshAttempt = Date.now()
  void refreshRegistrySnapshot().catch(() => console.warn("[caps] models.dev: обновление недоступно, сохранён прежний снимок"))
}

let onlineCache: { at: number; data: Record<string, RegistryProvider> } | null = null
let onlineInflight: Promise<Record<string, RegistryProvider> | null> | null = null

/**
 * Урезание живого ответа models.dev до полей, которые нужны хабу — та же логика,
 * что в scripts/update-models-registry.mjs. Терпимо к мусору апстрима: пустые
 * записи и незнакомые поля выкидываем, чтобы снимок не разбухал.
 */
function trimRegistry(raw: unknown): Record<string, RegistryProvider> {
  const data: Record<string, RegistryProvider> = {}
  if (!raw || typeof raw !== "object") return data
  for (const [pid, p] of Object.entries(raw as Record<string, unknown>)) {
    const prov = p as {
      name?: unknown
      models?: Record<
        string,
        {
          limit?: { context?: number; output?: number }
          modalities?: { input?: string[] }
          reasoning?: boolean
          tool_call?: boolean
          reasoning_options?: unknown
          cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number }
          interleaved?: unknown
        }
      >
    }
    if (!prov || typeof prov !== "object") continue
    const models: Record<string, RegistryEntry> = {}
    for (const [mid, m] of Object.entries(prov.models ?? {})) {
      const e: RegistryEntry = {}
      if (typeof m?.limit?.context === "number" && Number.isFinite(m.limit.context) && m.limit.context > 0) e.context = m.limit.context
      if (typeof m?.limit?.output === "number" && Number.isFinite(m.limit.output) && m.limit.output > 0) e.output = m.limit.output
      if (Array.isArray(m?.modalities?.input) && m.modalities.input.includes("image")) e.vision = true
      if (typeof m?.reasoning === "boolean") e.reasoning = m.reasoning
      if (typeof m?.tool_call === "boolean") e.tools = m.tool_call
      const validPrice = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0
      if (validPrice(m?.cost?.input) && validPrice(m?.cost?.output)) {
        e.pricing = { inputPer1M: m.cost.input, outputPer1M: m.cost.output,
          ...(validPrice(m.cost.cache_read) ? { cacheReadPer1M: m.cost.cache_read } : {}),
          ...(validPrice(m.cost.cache_write) ? { cacheWritePer1M: m.cost.cache_write } : {}) }
      }
      const interleaved = m?.interleaved
      if (typeof interleaved === "boolean") e.interleaved = interleaved
      else if (interleaved && typeof interleaved === "object" && "field" in interleaved && typeof interleaved.field === "string") e.interleaved = { field: interleaved.field }

      const ro = parseReasoningOptions(m?.reasoning_options)
      if (ro) e.reasoningOptions = ro
      if (Object.keys(e).length > 0) models[mid] = e
    }
    if (Object.keys(models).length > 0) {
      data[pid] = { name: typeof prov.name === "string" ? prov.name : pid, models }
    }
  }
  return data
}

async function fetchOnlineRegistry(): Promise<Record<string, RegistryProvider> | null> {
  if (onlineCache && Date.now() - onlineCache.at < ONLINE_TTL_MS) return onlineCache.data
  if (onlineInflight) return onlineInflight
  onlineInflight = (async () => {
    try {
      const res = await fetch(ONLINE_URL, { signal: AbortSignal.timeout(ONLINE_TIMEOUT_MS) })
      if (!res.ok) return onlineCache?.data ?? null
      const data = trimRegistry(await readRegistryResponse(res))
      onlineCache = { at: Date.now(), data }
      return data
    } catch {
      // Сеть недоступна/таймаут — тихо работаем на снимке.
      return onlineCache?.data ?? null
    } finally {
      onlineInflight = null
    }
  })()
  return onlineInflight
}

/**
 * Разбор `reasoning_options` из формата models.dev в наш тип. Терпимый к мусору:
 * в апстриме встречаются наборы вида `[null,"low","medium"]`, а неизвестные виды
 * управления (появятся позже) молча пропускаем, чтобы не ломать загрузку.
 * Возвращает null, если управлять нечем.
 */
function parseReasoningOptions(raw: unknown): ReasoningOption[] | null {
  if (!Array.isArray(raw)) return null
  const out: ReasoningOption[] = []
  for (const item of raw) {
    const o = item as { type?: unknown; values?: unknown; min?: unknown; max?: unknown; default?: unknown }
    if (o?.type === "effort") {
      const values = Array.isArray(o.values)
        ? o.values.filter((v): v is string => typeof v === "string" && v.trim() !== "")
        : []
      if (values.length > 0) {
        out.push({ type: "effort", values, ...(typeof o.default === "string" ? { default: o.default } : {}) })
      }
    } else if (o?.type === "toggle") {
      out.push({ type: "toggle", ...(typeof o.default === "boolean" ? { default: o.default } : {}) })
    } else if (o?.type === "budget_tokens") {
      out.push({
        type: "budget_tokens",
        ...(typeof o.min === "number" ? { min: o.min } : {}),
        ...(typeof o.max === "number" ? { max: o.max } : {}),
        ...(typeof o.default === "number" ? { default: o.default } : {}),
      })
    }
  }
  return out.length > 0 ? out : null
}

/** Как lookupModel, но с онлайн-фолбэком при промахе снимка. */
export async function lookupModelOnline(providerId: string, modelId: string): Promise<RegistryHit | null> {
  const local = lookupModel(providerId, modelId)
  if (local) return local
  const online = await fetchOnlineRegistry()
  if (!online) return null
  return lookupInMap(online, providerId, modelId)
}

/** Сколько всего записей в снимке — для диагностики и тестов. */
function registryStats(): { providers: number; models: number } {
  let models = 0
  for (const p of Object.values(REGISTRY)) models += Object.keys(p.models).length
  return { providers: Object.keys(REGISTRY).length, models }
}

/**
 * Состояние реестра для плитки в настройках: сколько записей видно поискам и
 * каким слоем — вшитым снимком из сборки или обновлённым из models.dev.
 */
export interface RegistrySnapshotInfo {
  providers: number
  models: number
  source: "bundled" | "persisted"
  updatedAt: string | null
}

export function getRegistrySnapshotInfo(): RegistrySnapshotInfo {
  const persisted = loadPersistedSnapshot()
  const stats = registryStats()
  return {
    providers: stats.providers,
    models: stats.models,
    source: persisted ? "persisted" : "bundled",
    updatedAt: persisted?.updatedAt || bundledMetadata.updatedAt || null,
  }
}

export interface RegistryRefreshResult extends RegistrySnapshotInfo {
  /** Провайдеров/моделей в свежем ответе models.dev (до наложения оверрайдов). */
  fetchedProviders: number
  fetchedModels: number
  sizeKb: number
}

/**
 * Обновление снимка по кнопке в настройках: тянет живой models.dev, урезает,
 * сохраняет в .mcp-hub/models-registry.json и подменяет рабочий REGISTRY на
 * лету — «Обнаружить модели» сразу видит свежие метаданные без перезапуска
 * сервера. Свежие данные заодно становятся онлайн-кэшем, поэтому повторные
 * lookup'ы не ходят в сеть.
 */
export async function refreshRegistrySnapshot(): Promise<RegistryRefreshResult> {
  const res = await fetch(ONLINE_URL, { signal: AbortSignal.timeout(ONLINE_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`models.dev вернул HTTP ${res.status}`)
  const providers = trimRegistry(await readRegistryResponse(res))
  let fetchedModels = 0
  for (const p of Object.values(providers)) fetchedModels += Object.keys(p.models).length
  if (fetchedModels === 0) throw new Error("реестр пуст — снимок не перезаписан")

  const updatedAt = new Date().toISOString()
  const home = getHubHome()
  mkdirSync(home, { recursive: true })
  const file = path.join(home, PERSISTED_FILE)
  writeFileSync(file, JSON.stringify({ _updatedAt: updatedAt, ...providers }))
  const snapshotBytes = readFileSync(file)
  const sizeKb = Math.round(snapshotBytes.length / 1024)
  console.info(`[caps] models.dev: ${updatedAt}, sha256=${createHash("sha256").update(snapshotBytes).digest("hex")}`)

  persistedLoaded = true
  persistedSnapshot = { updatedAt, providers }
  REGISTRY = buildRegistry()
  onlineCache = { at: Date.now(), data: providers }

  return {
    ...getRegistrySnapshotInfo(),
    fetchedProviders: Object.keys(providers).length,
    fetchedModels,
    sizeKb,
  }
}
