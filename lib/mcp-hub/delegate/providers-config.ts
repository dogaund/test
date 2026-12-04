/**
 * Чтение/запись/валидация llm-providers.json (§2).
 *
 * В отличие от mcp-servers.json (только factory-defaults, оверлей в ~/.mcp-hub),
 * реестр провайдеров живёт в одном файле в корне проекта и редактируется через
 * API (§4). Секреты в файл НЕ пишутся: `apiKeyEnv` — имя env-переменной.
 *
 * Валидация по образцу validateToolClassesConfig: битые записи пропускаются с
 * warning, не роняя загрузку остальных.
 */

import fs from "node:fs"
import { endpointPhysicalCapabilities } from '../agent/context-strategy'
import path from "node:path"
import { hasChatGptSession } from "./chatgpt-auth"
import { lookupModel, getRegistrySnapshotInfo } from "./models-registry"
import { MODELS_DEV_HOSTS } from "./capabilities/models-dev"
import { ROUND_TRIPS, sanitizeCapabilityOverrides } from "./capabilities/configuration"
import type { ReasoningOption } from "./models-registry"
// Д76: пол брони под ответ — им же ограничен снизу санитарный зажим выхода.
import { REQUEST_TIMEOUT_DEFAULT_MS, REQUEST_TIMEOUT_MIN_MS } from "./types"
import type {
  DelegateDefaults,
  EndpointRef,
  LLMProvider,
  LLMProvidersConfig,
  PoolBudgetMode,
  PoolRole,
  ProbeSettings,
  ProviderKey,
  ProviderModel,
  ProviderProbeSettings,
  ProviderProtocol,
  ProviderPricing,
  RotationPool,
  RotationStrategy,
  ScoreWeights,
  ToolCallingMode,
  VisionCapability,
} from "./types"

/**
 * Путь к файлу реестра. Резолвится лениво: env MCP_HUB_PROVIDERS_CONFIG
 * (для тестов и нестандартных деплоев) либо llm-providers.json в корне проекта.
 */
function configFile(): string {
  const override = process.env.MCP_HUB_PROVIDERS_CONFIG
  if (override && override.trim()) return path.resolve(override.trim())
  return path.join(process.cwd(), "llm-providers.json")
}

/** Абсолютный путь к файлу реестра — используется hot-reload вотчером. */
export function providersConfigPath(): string {
  return configFile()
}

const DEFAULT_DELEGATE_DEFAULTS: DelegateDefaults = {
  maxIterations: 25,
  maxRetries: 2,
  // Д38: 600с вместо 300с. Медленные reasoning-модели (deepseek-v4-pro у NVIDIA —
  // замерено 50–170с на коротком запросе) не укладывались в 300с вместе с повтором
  // и верификацией, и задача падала по жёсткому таймауту. Такие эндпоинты теперь
  // ещё и пессимизируются в ротации (SLOW_SCORE_PENALTY), поэтому больший бюджет
  // расходуется редко — он нужен как страховка, а не как обычный режим.
  taskTimeoutMs: 600_000,
  maxPoolConcurrency: 3,
}

/** Дефолтные настройки активных проб (§пробы 4.5). */
const DEFAULT_PROBE_SETTINGS: ProbeSettings = {
  enabled: true,
  intervalMs: 60_000,
  maxIntervalMs: 15 * 60_000,
  stabilityPct: 25,
  prompt: "hi",
}

const SLUG_RE = /^[a-z0-9-]+$/

/**
 * Д76: санитарный инвариант «выход не равен всему окну».
 *
 * Паспорт вида `context == output` (в снимке models.dev таких записей 1039,
 * например nvidia/nemotron-3-super 262144/262144) арифметически бессмыслен:
 * бронь под ответ забирает окно целиком, промпту не остаётся ничего, и пре-флайт
 * К5 обязан отбить задачу ДО запроса при любой непустой истории. Проверено на
 * nvidia/llama-3.1-nemotron-nano-vl-8b-v1: даже после того, как хаб выучил
 * реальное окно 16384, паспортный выход 16384 оставлял used = 926 + 16384 = 17310
 * против порога floor(16384 × 0.95) = 15564 — модель оставалась неработоспособной
 * уже по второй причине.
 *
 * Почему делим окно пополам, а не зажимаем бронь по остатку: зажатая бронь
 * (effectiveMaxOutFor) вычитает промпт из окна, поэтому сумма «промпт + бронь»
 * сокращается до почти константы, близкой к самому порогу, — и проверка начала бы
 * срабатывать ПО ПОСТРОЕНИЮ на любой истории. Эту ловушку уже проходили в Д74/Д76,
 * там же и решили не сравнивать жадную сумму с тем же остатком. Половина окна
 * гарантирует промпту не меньше места, чем ответу, и не зависит от размера истории.
 *
 * Только ПОНИЖАЕТ и срабатывает исключительно в вырожденном случае `out >= ctx`;
 * нормальные паспорта (out меньше ctx) проходят нетронутыми.
 */
export function clampOutputToWindow(contextTokens?: number, maxOutputTokens?: number): number | undefined {
  if (!isPositiveInt(contextTokens) || !isPositiveInt(maxOutputTokens)) return maxOutputTokens
  return Math.min(Math.floor(maxOutputTokens),Math.floor(contextTokens))
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0
}

function num(v: unknown, fallback: number, min = 0): number {
  return typeof v === "number" && Number.isFinite(v) && v >= min ? v : fallback
}

function normalizeVision(v: unknown): VisionCapability {
  return v === "weak" || v === "full" ? v : "none"
}

/**
 * Валидация заявленного в конфиге набора уровней размышления (кастомные шлюзы
 * вне MODELS_DEV_HOSTS — реестр models.dev про них молчит). Принимаем только
 * массивы вида [{type:"effort",values:[...]}] / [{type:"toggle"}] /
 * [{type:"budget_tokens",min,max}]; мусор → undefined (управления нет).
 */
function normalizeReasoningOptions(raw: unknown): ProviderModel["reasoningOptions"] {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: NonNullable<ProviderModel["reasoningOptions"]> = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const r = item as Record<string, unknown>
    if (r.type === "effort" && Array.isArray(r.values) && r.values.every(v => typeof v === "string" && v.trim()) && r.values.length > 0) {
      out.push({ type: "effort", values: r.values as string[] })
    } else if (r.type === "toggle") {
      out.push({ type: "toggle" })
    } else if (r.type === "budget_tokens" && (r.min === undefined || isPositiveInt(r.min)) && (r.max === undefined || isPositiveInt(r.max))) {
      out.push({ type: "budget_tokens", ...(r.min !== undefined ? { min: Number(r.min) } : {}), ...(r.max !== undefined ? { max: Number(r.max) } : {}) })
    }
  }
  return out.length > 0 ? out : undefined
}

function normalizeToolCalling(v: unknown): ToolCallingMode {
  return v === "json-prompt" ? "json-prompt" : "native"
}

function normalizeProtocol(v: unknown): ProviderProtocol | null {
  return v === "openai" || v === "anthropic" ? v : null
}

function normalizeRotation(v: unknown): RotationStrategy {
  return v === "round-robin" || v === "least-latency" || v === "fastest-tokens" || v === "adaptive-speed"
    ? v
    : "failover"
}

function optPricing(raw: unknown): ProviderPricing | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const r = raw as Record<string, unknown>
  if (r.inputPer1M === undefined && r.outputPer1M === undefined) return undefined
  const optional = (key: string) => typeof r[key] === "number" && Number.isFinite(r[key]) && (r[key] as number) >= 0 ? r[key] as number : undefined
  return { inputPer1M: num(r.inputPer1M, 0, 0), outputPer1M: num(r.outputPer1M, 0, 0), cacheReadPer1M: optional("cacheReadPer1M"), cacheWritePer1M: optional("cacheWritePer1M"), source: r.source === "models.dev" ? "models.dev" : r.source === "manual" || num(r.inputPer1M, 0, 0) > 0 || num(r.outputPer1M, 0, 0) > 0 || optional("cacheReadPer1M") !== undefined || optional("cacheWritePer1M") !== undefined ? "manual" : undefined, updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : undefined }
}

/** Размерности квоты, допустимые в declaredLimits (Н8). Держим в синхроне с QuotaDimension. */
const DECLARED_LIMIT_DIMS = ["rps", "rpm", "tpm", "rph", "rpd", "rpw", "tokens-day", "tokens-week"] as const

/**
 * Д8: нормализует объявленные оператором лимиты модели. Принимает объект
 * {rpm?, tpm?, rph?, rpd?, rpw?, tokens-day?, tokens-week?} с положительными целыми; прочее
 * и значения ≤0 отбрасываются. Пустой результат → undefined (поле не хранится).
 */
function optDeclaredLimits(raw: unknown): ProviderModel["declaredLimits"] | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const r = raw as Record<string, unknown>
  const out: NonNullable<ProviderModel["declaredLimits"]> = {}
  let any = false
  for (const dim of DECLARED_LIMIT_DIMS) {
    const v = r[dim]
    // Н8: 0 сохраняем как ЯВНЫЙ безлимит (оператор снял лимит по оси); отбрасываем
    // лишь отрицательные/нечисловые. undefined/пропуск — ось просто не задана.
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      out[dim] = Math.floor(v)
      any = true
    }
  }
  return any ? out : undefined
}

/**
 * Д34: складывает легаси-поле `model.rpm` в единственный источник —
 * `declaredLimits.rpm`. Конфиги, написанные до объединения, продолжают работать
 * без правки руками.
 *
 * `declaredLimits` главнее: если заполнены оба, значение оттуда и остаётся —
 * это поле новее и описывает все размерности сразу, тогда как `rpm` знал только
 * про минуты. `rpm: 0` (в старой схеме — «без лимита») намеренно не переносим:
 * declaredLimits хранит лишь положительные лимиты, а отсутствие записи и есть
 * «лимит неизвестен».
 */
function foldLegacyRpm(
  declared: ProviderModel["declaredLimits"] | undefined,
  legacyRpm: unknown,
): ProviderModel["declaredLimits"] | undefined {
  if (declared?.rpm !== undefined) return declared
  if (!isPositiveInt(legacyRpm)) return declared
  return { ...(declared ?? {}), rpm: Math.floor(legacyRpm) }
}

/**
 * Сверяет выбранную глубину размышления с тем, чем модель реально умеет
 * управлять. Возвращает undefined («по умолчанию, ничего не отправляем»), если
 * управления нет или значение не из набора.
 *
 * Вид управления у каждой модели свой, поэтому проверка идёт по фактическим
 * опциям: для effort значение обязано входить в values, для toggle это "on"/"off",
 * для budget_tokens — число, зажатое в min..max.
 */
function sanitizeReasoningEffort(
  value: string | number | undefined,
  options: ReasoningOption[] | undefined,
): string | number | undefined {
  if (value === undefined || !options?.length) return undefined
  for (const o of options) {
    if (o.type === "effort" && typeof value === "string" && o.values.includes(value)) return value
    if (o.type === "toggle" && (value === "on" || value === "off")) return value
    if (o.type === "budget_tokens" && typeof value === "number" && Number.isFinite(value)) {
      const min = typeof o.min === "number" ? o.min : Number.NEGATIVE_INFINITY
      const max = typeof o.max === "number" ? o.max : Number.POSITIVE_INFINITY
      return Math.min(Math.max(Math.floor(value), min), max)
    }
  }
  return undefined
}

/**
 * Нормализует пул моделей. Принимает как массив строк ("glm-5.2"), так и
 * объектов {id, contextTokens, ...}. Гарантирует наличие первичной модели
 * `primaryModel` в списке (миграция со старой схемы one-model-per-provider).
 */
function normalizeModels(raw: unknown, primaryModel: string, providerId = ""): ProviderModel[] {
  const out: ProviderModel[] = []
  const seen = new Set<string>()
  const add = (m: ProviderModel) => {
    if (!m.id || seen.has(m.id)) return
    seen.add(m.id)
    // Д46: реестр — источник истины для паспорта модели (контекст/вывод/
    // vision/tools): ручные поля убраны из UI, точная запись провайдера в
    // реестре перекрывает сохранённые в конфиге значения при каждой
    // нормализации. Консенсус и промах реестра сохранённое не трогают: для
    // моделей вне реестра конфиг остаётся единственным знанием (заполняется
    // онлайн-фолбэком при обнаружении). reasoningOptions — всегда из реестра:
    // это набор возможностей модели, а не настройка оператора.
    const reg = providerId ? lookupModel(providerId, m.id) : null
    if (reg && reg.source === "provider") {
      if (reg.context) m.contextTokens = reg.context
      if (reg.output) m.maxOutputTokens = reg.output
      m.vision = reg.vision ? "full" : "none"
      if (reg.tools !== undefined) m.supportsTools = reg.tools
      m.reasoningOptions = reg.reasoningOptions
      if (reg.pricing && (!m.pricing || m.pricing.source === "models.dev")) m.pricing = { ...reg.pricing, source: "models.dev", updatedAt: getRegistrySnapshotInfo().updatedAt }
    }
    // Выбор глубины размышления сверяем с набором, который модель поддерживает
    // СЕЙЧАС. Набор берётся из снимка реестра и может измениться при его
    // регенерации: оператор мог выбрать "max", а модель после обновления знает
    // только low/medium/high — отправка такого значения кончится 400. Поэтому
    // невалидный выбор молча сбрасываем в «по умолчанию».
    m.reasoningEffort = sanitizeReasoningEffort(m.reasoningEffort, m.reasoningOptions)
    // Д76: ПОСЛЕ реестра — зажим по пределу, проверенному живым эндпоинтом.
    // Порядок обязателен: реестр выше присваивает контекст безусловно (Д46), и
    // зажим до него был бы немедленно затёрт завышенным паспортом. Наблюдалось на
    // nvidia/llama-3.1-nemotron-nano-vl-8b-v1: снимок models.dev обещал 32768 при
    // реальных 16384, и модель падала на 100 % запросов ещё до генерации.
    // Только ПОНИЖАЕМ: verifiedContextTokens — знание «эндпоинт отказал на этом
    // числе», оно не даёт права поднять паспорт выше заявленного.
    if (isPositiveInt(m.verifiedContextTokens)) {
      const verified = Math.floor(m.verifiedContextTokens)
      m.verifiedContextTokens = verified
      m.contextTokens = Math.min(m.contextTokens ?? verified, verified)
      if (m.maxOutputTokens) m.maxOutputTokens = Math.min(m.maxOutputTokens, verified)
    }
    // Д76: и в завершение — инвариант «выход не равен всему окну». Ставится ПОСЛЕ
    // всех источников (конфиг → реестр → выученный предел), потому что вырожденное
    // соотношение может создать любой из них: сам снимок models.dev, зажим по
    // выученному окну или их сочетание.
    m.maxOutputTokens = clampOutputToWindow(m.contextTokens, m.maxOutputTokens)
    out.push(m)
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        add({ id: item.trim(), enabled: true })
      } else if (item && typeof item === "object") {
        const r = item as Record<string, unknown>
        const id = typeof r.id === "string" ? r.id.trim() : ""
        if (!id) continue
        add({
          id,
          label: typeof r.label === "string" && r.label.trim() ? r.label.trim() : undefined,
          contextTokens: isPositiveInt(r.contextTokens) ? Math.floor(r.contextTokens) : undefined,
          // Д76: выученный предел окна. Сохраняется между перезапусками и
          // переживает регенерацию снимка реестра.
          verifiedContextTokens: isPositiveInt(r.verifiedContextTokens) ? Math.floor(r.verifiedContextTokens) : undefined,
          outputFloor:isPositiveInt(r.outputFloor)?Number(r.outputFloor):undefined,
          qualityCeilingTokens:isPositiveInt(r.qualityCeilingTokens)?Number(r.qualityCeilingTokens):undefined,
          cacheTtlSeconds:isPositiveInt(r.cacheTtlSeconds)?Number(r.cacheTtlSeconds):undefined,
          serverCompaction:r.serverCompaction===null?null:['anthropic-on-demand','anthropic-threshold','openai-inline','openai-endpoint'].includes(String(r.serverCompaction))?r.serverCompaction as ProviderModel['serverCompaction']:undefined,
          contextCapabilitiesCheckedAt:isPositiveInt(r.contextCapabilitiesCheckedAt)?Number(r.contextCapabilitiesCheckedAt):undefined,
          toolClearing:typeof r.toolClearing==='boolean'?r.toolClearing:undefined,
          thinkingClearing:typeof r.thinkingClearing==='boolean'?r.thinkingClearing:undefined,
          exactCount:['count_tokens','tiktoken'].includes(String(r.exactCount))?r.exactCount as ProviderModel['exactCount']:undefined,
          enabled: r.enabled !== false,
          vision: r.vision === undefined ? undefined : normalizeVision(r.vision),
          // Д35: только явный boolean. Мусор в конфиге («false» строкой, 0) не
          // должен исключать модель из ротации, поэтому всё нераспознанное —
          // `undefined` («неизвестно, считаем что умеет»).
          supportsTools: typeof r.supportsTools === "boolean" ? r.supportsTools : undefined,
          maxOutputTokens: isPositiveInt(r.maxOutputTokens) ? Math.floor(r.maxOutputTokens) : undefined,
          // Per-model переопределения лимитов (наследуются от провайдера, если не заданы).
          requestTimeoutMs: isPositiveInt(r.requestTimeoutMs) ? Math.floor(r.requestTimeoutMs) : undefined,
          // Кастомные шлюзы вне MODELS_DEV_HOSTS (напр. dahl/inference.dahl.global):
          // набор уровней размышления заявляется в конфиге оператором шлюза —
          // реестр models.dev про него молчит. Без переноса набор терялся при
          // каждой нормализации → reasoning_effort в запросе = 400 «Effort не
          // поддерживается» → 3 фейла подряд → суточный бан эндпоинта (баг
          // S21-очереди 2026-12-03). Реестр (reg.source==="provider") ниже
          // по-прежнему перекрывает это значение своим.
          reasoningOptions: normalizeReasoningOptions(r.reasoningOptions),
          pricing: optPricing(r.pricing),
          // Д34: лимиты модели живут в ЕДИНСТВЕННОМ поле `declaredLimits`.
          // Раньше минутный лимит можно было задать двумя способами — `model.rpm`
          // (его читал троттлинг провайдера) и `declaredLimits.rpm` (его читал
          // пейсер профиля). Два знания об одном лимите расходились при правке
          // одного из них, а операторы Groq заполняли оба вручную. Легаси-`rpm`
          // складываем в declaredLimits и дальше не носим.
          declaredLimits: foldLegacyRpm(optDeclaredLimits(r.declaredLimits), r.rpm),
          // Только строка/число: содержательная сверка с набором модели — ниже,
          // в add() против reasoningOptions из реестра.
          reasoningEffort:
            typeof r.reasoningEffort === "string" && r.reasoningEffort.trim()
              ? r.reasoningEffort.trim()
              : typeof r.reasoningEffort === "number" && Number.isFinite(r.reasoningEffort)
                ? r.reasoningEffort
                : undefined,
        })
      }
    }
  }
  // Миграция/страховка: первичная модель всегда присутствует.
  if (primaryModel && !seen.has(primaryModel)) {
    add({ id: primaryModel, enabled: true })
    out.unshift(out.pop()!)
  }
  return out
}

/**
 * Нормализует пул ключей. Принимает массив строк (имён env) или объектов
 * {id, apiKeyEnv, ...}. Гарантирует наличие первичного ключа `primaryEnv`.
 */
function normalizeKeys(raw: unknown, primaryEnv: string, primaryKey: string): ProviderKey[] {
  const out: ProviderKey[] = []
  const seenId = new Set<string>()
  const seenEnv = new Set<string>()
  const add = (k: ProviderKey) => {
    // Дедуп по id/env; запись без секрета (нет ни env, ни сырого ключа) отбрасывается.
    if (!k.id || seenId.has(k.id) || (!k.apiKeyEnv && !k.apiKey)) return
    if (k.apiKeyEnv && seenEnv.has(k.apiKeyEnv)) return
    seenId.add(k.id)
    if (k.apiKeyEnv) seenEnv.add(k.apiKeyEnv)
    out.push(k)
  }
  if (Array.isArray(raw)) {
    for (const [i, item] of raw.entries()) {
      if (typeof item === "string" && item.trim()) {
        // Строка = имя env-переменной (обратная совместимость).
        add({ id: `k${i + 1}`, apiKeyEnv: item.trim(), enabled: true })
      } else if (item && typeof item === "object") {
        const r = item as Record<string, unknown>
        const apiKeyEnv = typeof r.apiKeyEnv === "string" ? r.apiKeyEnv.trim() : ""
        const apiKey = typeof r.apiKey === "string" && r.apiKey.trim() ? r.apiKey.trim() : undefined
        if (!apiKeyEnv && !apiKey) continue
        const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : `k${i + 1}`
        add({
          id,
          label: typeof r.label === "string" && r.label.trim() ? r.label.trim() : undefined,
          apiKeyEnv,
          apiKey,
          enabled: r.enabled !== false,
        })
      }
    }
  }
  // Миграция/страховка: первичный ключ (сырой или env) всегда представлен.
  if ((primaryEnv && !seenEnv.has(primaryEnv)) || (out.length === 0 && primaryKey)) {
    out.unshift({ id: "primary", apiKeyEnv: primaryEnv, apiKey: primaryKey || undefined, enabled: true })
  }
  return out
}

/**
 * Валидирует одну запись провайдера. Возвращает null (с warning в onWarn),
 * если запись непригодна — тогда вызывающий её пропускает.
 */
export function validateProvider(raw: unknown, onWarn?: (msg: string) => void): LLMProvider | null {
  const warn = (m: string) => onWarn?.(m)
  if (!raw || typeof raw !== "object") {
    warn("llm-providers: запись не является объектом — пропущена")
    return null
  }
  const p = raw as Record<string, unknown>
  const id = typeof p.id === "string" ? p.id.trim() : ""
  if (!SLUG_RE.test(id)) {
    warn(`llm-providers: некорректный id "${String(p.id)}" (нужен slug [a-z0-9-]) — запись пропущена`)
    return null
  }
  const protocol = normalizeProtocol(p.protocol)
  if (!protocol) {
    warn(`llm-providers[${id}]: protocol должен быть "openai" | "anthropic" — запись пропущена`)
    return null
  }
  if (p.accountAuth === "zai-web") {
    warn(`llm-providers[${id}]: подключение Z.ai через браузер удалено — запись пропущена; используйте обычного провайдера с API-ключом`)
    return null
  }
  const accountAuth = p.accountAuth === "chatgpt" ? p.accountAuth : undefined
  if (p.accountAuth !== undefined && !accountAuth) {
    warn(`llm-providers[${id}]: неизвестный способ веб-авторизации`)
    return null
  }
  const accountEndpoint = accountAuth === "chatgpt" ? "https://chatgpt.com/backend-api/codex" : null
  if (accountEndpoint && (protocol !== "openai" || p.baseUrl !== accountEndpoint)) {
    warn(`llm-providers[${id}]: некорректный endpoint для веб-авторизации`)
    return null
  }
  if (typeof p.baseUrl !== "string" || !/^https?:\/\//.test(p.baseUrl)) {
    warn(`llm-providers[${id}]: baseUrl должен быть http(s)-URL — запись пропущена`)
    return null
  }
  // Первичная модель: явное поле model ИЛИ первый элемент models[].
  let primaryModel = typeof p.model === "string" ? p.model.trim() : ""
  if (!primaryModel && Array.isArray(p.models)) {
    const first = p.models.find((m) => typeof m === "string" ? m.trim() : m && typeof m === "object" && typeof (m as Record<string, unknown>).id === "string")
    if (typeof first === "string") primaryModel = first.trim()
    else if (first && typeof first === "object") primaryModel = String((first as Record<string, unknown>).id ?? "").trim()
  }
  if (!primaryModel) {
    warn(`llm-providers[${id}]: нужна хотя бы одна модель (model или models[]) — запись пропущена`)
    return null
  }
  const primaryEnv = typeof p.apiKeyEnv === "string" ? p.apiKeyEnv.trim() : ""
  const primaryKey = typeof p.apiKey === "string" && p.apiKey.trim() ? p.apiKey.trim() : ""
  // Account endpoints are fixed above, so their registry identity is known
  // even when the user gives the connection an arbitrary display ID.
  const caps = (p.capabilities ?? {}) as Record<string, unknown>
  const registryId = caps.modelsDev === "off" || isLocalBaseUrl(p.baseUrl) ? "" : accountAuth === "chatgpt" ? "openai" : MODELS_DEV_HOSTS[new URL(p.baseUrl).hostname] ?? ""
  const models = normalizeModels(p.models, primaryModel, registryId)
  const keys = normalizeKeys(p.keys, primaryEnv, primaryKey)
  if (accountAuth && keys.length === 0) keys.push({ id: "account", apiKeyEnv: "", enabled: true })
  const limits = (p.limits ?? {}) as Record<string, unknown>
  const pricing = (p.pricing ?? {}) as Record<string, unknown>
  return {
    id,
    label: typeof p.label === "string" && p.label.trim() ? p.label : id,
    protocol,
    accountAuth,
    baseUrl: p.baseUrl.replace(/\/+$/, ""),
    apiKeyEnv: keys[0]?.apiKeyEnv ?? primaryEnv,
    apiKey: keys[0]?.apiKey ?? (primaryKey || undefined),
    model: primaryModel,
    enabled: p.enabled !== false,
    freeTokens: p.freeTokens === true,
    useProxy: p.useProxy !== false,
    promptCaching: p.promptCaching === "auto" || p.promptCaching === false || p.promptCaching === "5m" || p.promptCaching === "1h" ? p.promptCaching : undefined,
    reasoningRoundTrip: ROUND_TRIPS.includes(p.reasoningRoundTrip as typeof ROUND_TRIPS[number]) ? p.reasoningRoundTrip as typeof ROUND_TRIPS[number] : undefined,
    capabilityOverrides: sanitizeCapabilityOverrides(p.capabilityOverrides),
    probes: normalizeProviderProbes(p.probes),
    models,
    keys,
    rotation: normalizeRotation(p.rotation),
    capabilities: {
      ...endpointPhysicalCapabilities(p.baseUrl,num(caps.maxContextTokens,models.find(model=>model.id===primaryModel)?.contextTokens ?? 0,0)),
      ...(caps.separateInputWindow===true?{separateInputWindow:true}:{}),
      outputFloor:isPositiveInt(caps.outputFloor)?Number(caps.outputFloor):undefined,
      qualityCeilingTokens:isPositiveInt(caps.qualityCeilingTokens)?Number(caps.qualityCeilingTokens):undefined,
      cacheTtlSeconds:isPositiveInt(caps.cacheTtlSeconds)?Number(caps.cacheTtlSeconds):undefined,
      exactCount:['count_tokens','tiktoken'].includes(String(caps.exactCount))?caps.exactCount as LLMProvider['capabilities']['exactCount']:undefined,
      serverCompaction:caps.serverCompaction===null?null:['anthropic-on-demand','anthropic-threshold','openai-inline','openai-endpoint'].includes(String(caps.serverCompaction))?caps.serverCompaction as LLMProvider['capabilities']['serverCompaction']:undefined,
      ...(isPositiveInt(caps.maxRequestTokens)?{maxRequestTokens:Math.floor(caps.maxRequestTokens)}:{}),
      ...(isPositiveInt(caps.maxRequestBytes)?{maxRequestBytes:Math.floor(caps.maxRequestBytes)}:{}),
      ...(caps.images && typeof caps.images==='object'?{images:caps.images as LLMProvider['capabilities']['images']}:{}),
      ...(caps.contextManagement && typeof caps.contextManagement==='object'?{contextManagement:caps.contextManagement as LLMProvider['capabilities']['contextManagement']}:{}),
      ...(caps.tokenCalibration && typeof caps.tokenCalibration==='object'?{tokenCalibration:caps.tokenCalibration as LLMProvider['capabilities']['tokenCalibration']}:{}),
      modelsDev: caps.modelsDev === "off" || caps.modelsDev === "snapshot-only" ? caps.modelsDev : "auto",
      vision: normalizeVision(caps.vision),
      toolCalling: normalizeToolCalling(caps.toolCalling),
      maxContextTokens: num(caps.maxContextTokens, 32_768, 1),
      maxOutputTokens: num(caps.maxOutputTokens, 4_096, 1),
    },
    limits: {
      requestTimeoutMs: num(limits.requestTimeoutMs, REQUEST_TIMEOUT_DEFAULT_MS, REQUEST_TIMEOUT_MIN_MS),
      maxConcurrent: isPositiveInt(limits.maxConcurrent) ? Math.floor(limits.maxConcurrent) : 2,
      rpm: num(limits.rpm, 30, 0),
      // Провайдер-уровневые declaredLimits (ручной ввод оператора): дефолт для
      // моделей без собственного лимита. Приоритет: model.declaredLimits > limits.declaredLimits.
      declaredLimits: optDeclaredLimits(limits.declaredLimits),
      // Окно квоты (§квоты 2.4): настройка оператора — тип окна, час/день сброса
      // (UTC). Сами лимиты токенов НЕ задаются вручную (только автообучение).
      quotaWindow: limits.quotaWindow === "week" ? "week" : "day",
      quotaResetHour: Math.min(23, Math.max(0, Math.floor(num(limits.quotaResetHour, 0, 0)))),
      quotaResetDay: Math.min(7, Math.max(1, Math.floor(num(limits.quotaResetDay, 1, 1)))),
      slowdownFactor: clamp01(limits.slowdownFactor, 0.4),
    },
    pricing: optPricing(pricing) ?? { inputPer1M: 0, outputPer1M: 0 },
  }
}

// ---------------------------------------------------------------------------
// Пулы ротации (§5): эндпоинт = провайдер × модель × ключ
// ---------------------------------------------------------------------------

/**
 * id пула «LLM воркеры» — исполнители. Историческое имя `default` сохранено,
 * чтобы не ломать ссылки в уже записанных задачах и статистике.
 */
export const DEFAULT_POOL_ID = "default"

/** id пула «ROUTER» — оркестраторы, раздающие подзадачи воркерам. */
const ROUTER_POOL_ID = "router"

/**
 * id пула «VISION» — модели-«глаза»: распознают скриншоты для рабочих моделей
 * без зрения (vision-делегация сессии агента, TZ.md часть 2).
 */
const SUMMARY_POOL_ID = "summary"
const VISION_POOL_ID = "vision"

/** Имена системных пулов: заданы кодом, оператор их не меняет. */
const WORKERS_POOL_NAME = "LLM воркеры"
const ROUTER_POOL_NAME = "ROUTER"
const VISION_POOL_NAME = "VISION"

/**
 * Пулы системные, оператор не может добавить свой. Всё, что не входит в этот
 * набор, отбрасывается миграцией.
 */
const RESERVED_POOL_IDS: readonly string[] = [DEFAULT_POOL_ID, ROUTER_POOL_ID, VISION_POOL_ID, SUMMARY_POOL_ID]

/** Стабильный строковый ключ ссылки на эндпоинт (для сравнения/дедупа). */
export function endpointRefKey(e: EndpointRef): string {
  return `${e.providerId}\u0000${e.model}\u0000${e.keyId}`
}

function clamp01(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? v : fallback
}

/**
 * Нормализует настройки фоновых проб провайдера (§пробы). По умолчанию пробы
 * включены с интервалом 60 минут на эндпоинт; интервал зажимается в 1..1440 мин
 * (сутки), чтобы одна проба не могла выесть дневной лимит и не была бессмысленно
 * частой.
 */
function normalizeProviderProbes(raw: unknown): ProviderProbeSettings {
  const p = (raw ?? {}) as Record<string, unknown>
  const minutes = num(p.intervalMinutes, 60, 1)
  const freshness = num(p.preflightFreshnessMinutes, 60, 1)
  return {
    enabled: p.enabled !== false,
    intervalMinutes: Math.min(1440, Math.max(1, Math.floor(minutes))),
    // Предполётная проба по умолчанию выключена (§пробы preflight): лишний вызов = расход RPD.
    preflightEnabled: p.preflightEnabled === true,
    preflightFreshnessMinutes: Math.min(1440, Math.max(1, Math.floor(freshness))),
  }
}

/** id ключей провайдера для перечисления эндпоинтов (синтетический "local", если ключей нет). */
function endpointKeyIds(p: LLMProvider, onlyEnabled: boolean): string[] {
  const keys = onlyEnabled ? p.keys.filter((k) => k.enabled) : p.keys
  if (keys.length === 0 && isLocalBaseUrl(p.baseUrl)) return ["local"]
  return keys.map((k) => k.id)
}

/**
 * Перечисляет все эндпоинты (провайдер × модель × ключ) по реестру. `onlyEnabled`
 * = только включённые провайдеры/модели/ключи (для дефолт-пула и «пригодности»);
 * иначе — вообще все (для дерева выбора в UI).
 */
export function enumerateEndpoints(providers: LLMProvider[], onlyEnabled: boolean): EndpointRef[] {
  const out: EndpointRef[] = []
  for (const p of providers) {
    if (onlyEnabled && !p.enabled) continue
    const models = onlyEnabled ? p.models.filter((m) => m.enabled) : p.models
    const keyIds = endpointKeyIds(p, onlyEnabled)
    for (const m of models) for (const keyId of keyIds) out.push({ providerId: p.id, model: m.id, keyId })
  }
  return out
}

/**
 * Н4: дефолтный порог ожидания освобождения удержанного эндпоинта (мс) — ОДИН шаг.
 *
 * Было 90 с. Снижено до 60 с по требованию заказчика: держать задачу дольше
 * минуты бессмысленно, лучше сразу вернуть отказ с причиной и сроком сброса,
 * чтобы заказчик сам решил — ждать или менять пул. Если ближайшее освобождение
 * дальше этого порога, задача НЕ ставится в ожидание вовсе: отказ немедленный
 * (см. ветку «Ближайшее освобождение ... > порога ожидания» в service.ts).
 */
export const DEFAULT_MAX_HOLD_WAIT_MS = 60_000

/**
 * Д38: дедлайн на СУММАРНОЕ ожидание задачи в лестнице Н4 (мс).
 *
 * `DEFAULT_MAX_HOLD_WAIT_MS` ограничивает ОДИН шаг ожидания, а не задачу целиком,
 * поэтому задача могла копить шаги без предела: замер по журналу — dt_e89f7d4f
 * набрала 23 шага по ~63 с (656 с) и умерла рестартом хаба, dt_a6b79c07 — 9 шагов
 * и «квота исчерпана». Каждый отдельный шаг был законным, предела не возникало.
 *
 * Было 240 с (4 минуты). Снижено до 121 с по требованию заказчика.
 *
 * Почему НЕ 60 с, как шаг: при равных значениях этот порог недостижим —
 * задача всегда упирается в предел одного шага, и проверка суммы никогда не
 * срабатывает, то есть один из двух порогов оказывается мёртвым кодом.
 * 121 с = два шага по 60 с плюс 1 с зазора на накладные расходы.
 *
 * Практический смысл пары порогов: один шаг ожидания не длиннее минуты,
 * суммарно не больше двух таких шагов, после чего задача завершается отказом
 * с указанием причины, удержанного эндпоинта и оценки срока освобождения.
 * Молчаливого накопления шагов на минуты и часы больше нет.
 */
export const DEFAULT_MAX_HOLD_WAIT_TOTAL_MS = 121_000

/**
 * 2.1: дефолтный режим расходования календарного бюджета — `burst`
 * (совместим с прежним поведением: тратим свободно, темп сдерживает только
 * минутный пейсер Н9). `steady` включает оператор осознанно.
 */
export const DEFAULT_BUDGET_MODE: PoolBudgetMode = "burst"

/**
 * Пул «ROUTER» (миграция): создаётся ВЫКЛЮЧЕННЫМ и ПУСТЫМ, чтобы появление
 * пула само по себе не меняло поведение системы — до явного включения
 * оператором задачи идут напрямую на пул воркеров, как раньше.
 *
 * Настройки ротации здесь номинальные: для роли `router` они не читаются,
 * потому что берутся из пула воркеров (решение заказчика — настройки общие).
 */
function makeRouterPool(): RotationPool {
  return {
    id: ROUTER_POOL_ID,
    name: ROUTER_POOL_NAME,
    role: "router",
    strategy: "adaptive-speed",
    exploreRatio: 0.15,
    sticky: true,
    warmupSuccesses: 3,
    enabled: false,
    autoCompressHistory: true,
    maxHoldWaitMs: DEFAULT_MAX_HOLD_WAIT_MS,
    budgetMode: DEFAULT_BUDGET_MODE,
    endpoints: [],
    excludedEndpoints: [],
    isDefault: false,
  }
}

/**
 * Пул «VISION» (миграция): создаётся ВКЛЮЧЁННЫМ, но ПУСТЫМ. Пустой пул ничего
 * не меняет: vision-делегация при пустом/выключенном пуле мягко откатывается
 * к vision-моделям пула воркеров (requireVision-фильтр) — поведение до
 * появления пула. Как только оператор отмечает эндпоинты, «глазами» становятся
 * СТРОГО они.
 */
function makeSummaryPool(): RotationPool {
  return {...makeRouterPool(), id: SUMMARY_POOL_ID, name: "SUMMARY", role: "summary", enabled: false, freeOnly: false}
}

function makeVisionPool(): RotationPool {
  return {
    id: VISION_POOL_ID,
    name: VISION_POOL_NAME,
    role: "vision",
    strategy: "adaptive-speed",
    exploreRatio: 0.15,
    sticky: true,
    warmupSuccesses: 3,
    enabled: true,
    autoCompressHistory: true,
    maxHoldWaitMs: DEFAULT_MAX_HOLD_WAIT_MS,
    budgetMode: DEFAULT_BUDGET_MODE,
    endpoints: [],
    excludedEndpoints: [],
    isDefault: false,
  }
}

/** Пул «по умолчанию» из всех включённых эндпоинтов реестра (§5.9, миграция). */
function makeDefaultPool(providers: LLMProvider[]): RotationPool {
  return {
    id: DEFAULT_POOL_ID,
    name: WORKERS_POOL_NAME,
    role: "workers",
    strategy: "adaptive-speed",
    exploreRatio: 0.15,
    sticky: true,
    warmupSuccesses: 3,
    enabled: true,
    // К1: авто-компрессия истории включена по умолчанию — длинная задача при
    // дефолтных настройках сжимается и не падает по переполнению контекста.
    autoCompressHistory: true,
    maxHoldWaitMs: DEFAULT_MAX_HOLD_WAIT_MS,
    budgetMode: DEFAULT_BUDGET_MODE,
    endpoints: enumerateEndpoints(providers, true),
    excludedEndpoints: [],
    isDefault: true,
  }
}

/** Дефолтные веса score-функции adaptive-speed (§1.6). Сумма = 1. */
export const DEFAULT_SCORE_WEIGHTS: ScoreWeights = { tps: 0.6, ttft: 0.2, reliability: 0.15, recency: 0.05 }

/**
 * Нормализует пользовательские веса score (§1.6): каждое значение — конечное
 * число ≥ 0; если сумма нулевая или запись битая — возвращается undefined
 * (пул использует дефолт). Нормировку к сумме 1 делает сам ротатор.
 */
function normalizeScoreWeights(raw: unknown): ScoreWeights | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const r = raw as Record<string, unknown>
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null
  const tps = num(r.tps)
  const ttft = num(r.ttft)
  const reliability = num(r.reliability)
  const recency = num(r.recency)
  if (tps === null || ttft === null || reliability === null || recency === null) return undefined
  if (tps + ttft + reliability + recency <= 0) return undefined
  return { tps, ttft, reliability, recency }
}

function normalizeEndpointRefs(raw: unknown): EndpointRef[] {
  if (!Array.isArray(raw)) return []
  const out: EndpointRef[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const r = item as Record<string, unknown>
    const providerId = typeof r.providerId === "string" ? r.providerId.trim() : ""
    const model = typeof r.model === "string" ? r.model.trim() : ""
    const keyId = typeof r.keyId === "string" ? r.keyId.trim() : ""
    if (!providerId || !model || !keyId) continue
    const ref: EndpointRef = { providerId, model, keyId }
    const k = endpointRefKey(ref)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(ref)
  }
  return out
}

export function normalizePool(raw: unknown, onWarn?: (m: string) => void): RotationPool | null {
  if (!raw || typeof raw !== "object") {
    onWarn?.("llm-providers.pools: запись не является объектом — пропущена")
    return null
  }
  const r = raw as Record<string, unknown>
  const id = typeof r.id === "string" ? r.id.trim() : ""
  if (!SLUG_RE.test(id)) {
    onWarn?.(`llm-providers.pools: некорректный id "${String(r.id)}" (нужен slug [a-z0-9-]) — пропущен`)
    return null
  }
  // Роль выводится из id: пулы системные и переименованию не подлежат, поэтому
  // доверять произвольному полю `role` из файла незачем — id надёжнее.
  const role: PoolRole = id === ROUTER_POOL_ID ? "router" : id === VISION_POOL_ID ? "vision" : id === SUMMARY_POOL_ID ? "summary" : "workers"
  return {
    id,
    // Имя тоже задаётся ролью, а не файлом: иначе конфиг, записанный до
    // разделения на роли, оставил бы воркерам старое «По умолчанию».
    name: role === "router" ? ROUTER_POOL_NAME : role === "vision" ? VISION_POOL_NAME : role === "summary" ? "SUMMARY" : WORKERS_POOL_NAME,
    role,
    freeOnly: role === "summary" && r.freeOnly === true,
    strategy: normalizeRotation(r.strategy),
    exploreRatio: clamp01(r.exploreRatio, 0.15),
    scoreWeights: normalizeScoreWeights(r.scoreWeights),
    sticky: r.sticky !== false,
    warmupSuccesses: isPositiveInt(r.warmupSuccesses) ? Math.floor(r.warmupSuccesses) : 3,
    enabled: r.enabled !== false,
    // К1: авто-компрессия по умолчанию ВКЛючена — выключается только явным false.
    autoCompressHistory: r.autoCompressHistory !== false,
    // ARCH7 7.6: contextSoftFactor / toolResultBudgetRatio / summaryMinRatio /
    // noteIntervalIterations удалены (не влияли на воркер); сохранённые значения
    // отбрасываются здесь — это и есть миграция формата пула.
    // Н4: порог ожидания освобождения лимита; неположительное/битое → дефолт.
    maxHoldWaitMs:
      typeof r.maxHoldWaitMs === "number" && Number.isFinite(r.maxHoldWaitMs) && r.maxHoldWaitMs >= 0
        ? Math.floor(r.maxHoldWaitMs)
        : DEFAULT_MAX_HOLD_WAIT_MS,
    // 2.1: режим расходования календарного бюджета; неизвестное значение → burst.
    budgetMode: r.budgetMode === "steady" ? "steady" : DEFAULT_BUDGET_MODE,
    endpoints: normalizeEndpointRefs(r.endpoints),
    excludedEndpoints: normalizeEndpointRefs(r.excludedEndpoints),
    isDefault: r.isDefault === true,
  }
}

/**
 * Нормализует пулы + миграция (§5.9):
 *  - битые записи и дубли id отбрасываются;
 *  - если нет дефолт-пула — создаётся из всех включённых эндпоинтов;
 *  - «протухшие» ссылки (исчез провайдер/модель/ключ) вычищаются;
 *  - включённые эндпоинты, не входящие НИ В ОДИН пул, добавляются в дефолтный
 *    (новые провайдеры доступны сразу, но пулы остаются редактируемыми).
 */
export function normalizePools(
  raw: unknown,
  providers: LLMProvider[],
  onWarn?: (m: string) => void,
): RotationPool[] {
  const rawArr = Array.isArray(raw) ? raw : []
  const pools: RotationPool[] = []
  const seen = new Set<string>()
  for (const item of rawArr) {
    const pool = normalizePool(item, onWarn)
    if (!pool) continue
    if (seen.has(pool.id)) {
      onWarn?.(`llm-providers.pools: дубль id "${pool.id}" — вторая запись пропущена`)
      continue
    }
    // Пулов ровно два и они системные: добавляемые пулы отменены. Лишние записи
    // отбрасываются. Их эндпоинты НЕ переносятся: такие пулы никогда не
    // участвовали в исполнении (параметр выбора пула заказчику не выставлялся),
    // поэтому переносить нечего.
    if (!RESERVED_POOL_IDS.includes(pool.id)) {
      onWarn?.(`llm-providers.pools: пул "${pool.id}" не системный — отброшен (пулы: default, router, vision)`)
      continue
    }
    seen.add(pool.id)
    pools.push(pool)
  }
  // Пул воркеров: ровно один и всегда есть. Выключить его РАЗРЕШЕНО — раньше
  // нормализация насильно возвращала enabled=true, и снятый оператором тумблер
  // молча откатывался. Оба пула выключены — это законное состояние «делегирование
  // отключено»: агент честно просит включить пул, а во внешнюю выдачу
  // (tools/list) инструменты делегирования просто не попадают.
  let def = pools.find((p) => p.id === DEFAULT_POOL_ID)
  if (!def) {
    def = makeDefaultPool(providers)
    pools.unshift(def)
  }
  def.role = "workers"
  def.isDefault = true
  for (const p of pools) if (p !== def) p.isDefault = false
  // Пул ROUTER: если его нет — создаётся выключенным и пустым, то есть
  // поведение системы не меняется до явного включения оператором.
  if (!pools.some((p) => p.id === ROUTER_POOL_ID)) pools.push(makeRouterPool())
  // Пул VISION: если его нет — создаётся включённым, но пустым: пустой пул не
  // меняет поведение (мягкий откат на vision-модели воркеров), а тумблер и
  // состав сразу доступны оператору.
  if (!pools.some((p) => p.id === VISION_POOL_ID)) pools.push(makeVisionPool())
  if (!pools.some((p) => p.id === SUMMARY_POOL_ID)) pools.push(makeSummaryPool())
  // Прунинг «протухших» ссылок (провайдер/модель/ключ исчез) во всех пулах.
  const valid = new Set(enumerateEndpoints(providers, false).map(endpointRefKey))
  for (const pool of pools) {
    pool.endpoints = pool.endpoints.filter((e) => valid.has(endpointRefKey(e)))
    if (pool.excludedEndpoints?.length) {
      pool.excludedEndpoints = pool.excludedEndpoints.filter((e) => valid.has(endpointRefKey(e)))
    }
  }
  // Непокрытые включённые эндпоинты — в дефолт-пул, НО пропуская явно
  // исключённые оператором (иначе снятая галочка откатывалась бы при каждой
  // нормализации). Новые эндпоинты (не в excluded) по-прежнему доступны сразу.
  const excluded = new Set((def.excludedEndpoints ?? []).map(endpointRefKey))
  // Покрытие считается ТОЛЬКО по пулу воркеров. Раньше учитывались все пулы, и
  // с появлением ROUTER это дало бы тихий побочный эффект: модель, добавленная
  // в ROUTER, считалась бы «покрытой» и перестала бы автодобавляться в воркеров,
  // то есть выбор оркестратора незаметно вычёркивал бы модель из исполнителей.
  // Пулы независимы (модель разрешено держать в обоих одновременно).
  const covered = new Set<string>()
  for (const e of def.endpoints) covered.add(endpointRefKey(e))
  for (const e of enumerateEndpoints(providers, true)) {
    const k = endpointRefKey(e)
    if (!covered.has(k) && !excluded.has(k)) {
      def.endpoints.push(e)
      covered.add(k)
    }
  }
  return pools
}

/** Нормализует секцию `probes` (§пробы 4.5): битые значения → дефолты. */
function normalizeProbeSettings(raw: unknown): ProbeSettings {
  const p = (raw ?? {}) as Record<string, unknown>
  const intervalMs = isPositiveInt(p.intervalMs) ? Math.floor(p.intervalMs) : DEFAULT_PROBE_SETTINGS.intervalMs
  const maxIntervalMs = isPositiveInt(p.maxIntervalMs) ? Math.floor(p.maxIntervalMs) : DEFAULT_PROBE_SETTINGS.maxIntervalMs
  return {
    enabled: p.enabled !== false,
    intervalMs,
    maxIntervalMs: Math.max(intervalMs, maxIntervalMs),
    stabilityPct: num(p.stabilityPct, DEFAULT_PROBE_SETTINGS.stabilityPct, 0),
    prompt: typeof p.prompt === "string" && p.prompt.trim() ? p.prompt.trim() : DEFAULT_PROBE_SETTINGS.prompt,
  }
}

function normalizeDefaults(raw: unknown): DelegateDefaults {
  const d = (raw ?? {}) as Record<string, unknown>
  return {
    maxIterations: isPositiveInt(d.maxIterations) ? Math.floor(d.maxIterations) : DEFAULT_DELEGATE_DEFAULTS.maxIterations,
    maxRetries: num(d.maxRetries, DEFAULT_DELEGATE_DEFAULTS.maxRetries, 0),
    taskTimeoutMs: isPositiveInt(d.taskTimeoutMs) ? Math.floor(d.taskTimeoutMs) : DEFAULT_DELEGATE_DEFAULTS.taskTimeoutMs,
    maxPoolConcurrency: isPositiveInt(d.maxPoolConcurrency)
      ? Math.floor(d.maxPoolConcurrency)
      : DEFAULT_DELEGATE_DEFAULTS.maxPoolConcurrency,
  }
}

/**
 * Читает и валидирует llm-providers.json. Дубли id отбрасываются (первый
 * выигрывает). Отсутствующий/битый файл => пустой реестр (zero-provider режим).
 */
export function readProvidersConfig(onWarn?: (msg: string) => void): LLMProvidersConfig {
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(configFile(), "utf-8"))
  } catch {
    return {
      providers: [],
      defaults: { ...DEFAULT_DELEGATE_DEFAULTS },
      pools: normalizePools([], [], onWarn),
      probes: { ...DEFAULT_PROBE_SETTINGS },
    }
  }
  const root = (parsed ?? {}) as Record<string, unknown>
  const rawProviders = Array.isArray(root.providers) ? root.providers : []
  const seen = new Set<string>()
  const providers: LLMProvider[] = []
  for (const raw of rawProviders) {
    const provider = validateProvider(raw, onWarn)
    if (!provider) continue
    if (seen.has(provider.id)) {
      onWarn?.(`llm-providers: дубль id "${provider.id}" — вторая запись пропущена`)
      continue
    }
    seen.add(provider.id)
    providers.push(provider)
  }
  const defaults = normalizeDefaults(root.defaults)
  const pools = normalizePools(root.pools, providers, onWarn)
  const probes = normalizeProbeSettings(root.probes)
  // Инвариант A.2.4: requestTimeoutMs одного запроса не должен быть ≥ потолка всей задачи —
  // иначе жёсткий таймаут задачи сработает раньше, чем провайдер успеет ответить/повторить.
  for (const p of providers) {
    if (p.limits.requestTimeoutMs >= defaults.taskTimeoutMs) {
      onWarn?.(
        `llm-providers[${p.id}]: requestTimeoutMs (${p.limits.requestTimeoutMs}мс) ≥ ` +
          `taskTimeoutMs (${defaults.taskTimeoutMs}мс) — запрос не успеет повториться до жёсткого таймаута задачи`,
      )
    }
    // Д28: раньше проверялась только ВЕРХНЯЯ граница, поэтому таймаут в 1 с
    // проходил валидацию молча и рвал каждый живой запрос по `request-timeout`.
    // Значение у самого минимума практически всегда означает ошибку настройки:
    // реальный ответ занимает сотни миллисекунд и больше.
    if (p.limits.requestTimeoutMs <= REQUEST_TIMEOUT_MIN_MS) {
      onWarn?.(
        `llm-providers[${p.id}]: requestTimeoutMs (${p.limits.requestTimeoutMs}мс) на нижней границе — ` +
          `живые запросы будут обрываться по таймауту; обычное значение ${REQUEST_TIMEOUT_DEFAULT_MS}мс`,
      )
    }
    // Тот же контроль для per-model переопределений: buildProviderView делает их
    // эффективными в рантайме, значит и диагностировать их нужно наравне.
    for (const m of p.models ?? []) {
      if (m.requestTimeoutMs !== undefined && m.requestTimeoutMs <= REQUEST_TIMEOUT_MIN_MS) {
        onWarn?.(
          `llm-providers[${p.id}].models[${m.id}]: requestTimeoutMs (${m.requestTimeoutMs}мс) на нижней границе — ` +
            `запросы этой модели будут обрываться по таймауту`,
        )
      }
    }
  }
  return { providers, defaults, pools, probes }
}

/** Атомарно записывает реестр (tmp + rename). Секреты в файл не попадают по построению. */
export function writeProvidersConfig(config: LLMProvidersConfig): void {
  const file = configFile()
  const tmp = `${file}.tmp`
  const body = JSON.stringify(config, null, 2) + "\n"
  fs.writeFileSync(tmp, body, "utf-8")
  fs.renameSync(tmp, file)
}

/** Задана ли непустая env-переменная с именем `env`. */
function envKeyPresent(env: string): boolean {
  const value = process.env[env]
  return typeof value === "string" && value.trim().length > 0
}

/**
 * Провайдер пригоден по ключам, если задан хотя бы один enabled-ключ ИЛИ это
 * локальный baseUrl (LM Studio / Ollama / vLLM), которому ключ не нужен.
 */
export function isKeyPresent(provider: LLMProvider): boolean {
  if (provider.accountAuth === "chatgpt") return hasChatGptSession()
  const enabledKeys = provider.keys.filter((k) => k.enabled && (k.apiKeyEnv || k.apiKey))
  if (enabledKeys.length === 0) return isLocalBaseUrl(provider.baseUrl)
  return enabledKeys.some((k) => keyEntryPresent(provider, k))
}

/**
 * Наличие секрета для конкретного ключа пула. Сырой `apiKey` присутствует
 * всегда; иначе смотрим env; локальный baseUrl без ключа — ок.
 */
export function keyEntryPresent(provider: LLMProvider, key: ProviderKey): boolean {
  if (provider.accountAuth === "chatgpt") return key.enabled && hasChatGptSession()
  if (key.apiKey && key.apiKey.trim()) return true
  if (!key.apiKeyEnv) return isLocalBaseUrl(provider.baseUrl)
  return envKeyPresent(key.apiKeyEnv)
}

/** enabled-модели провайдера (для ротации). */
export function enabledModels(provider: LLMProvider): ProviderModel[] {
  return provider.models.filter((m) => m.enabled)
}

/** enabled-ключи провайдера с присутствующим секретом (для ротации). */
export function usableKeys(provider: LLMProvider): ProviderKey[] {
  const enabled = provider.keys.filter((k) => k.enabled)
  const present = enabled.filter((k) => keyEntryPresent(provider, k))
  // Локальный провайдер без ключей: синтетический «пустой» ключ.
  if (present.length === 0 && enabled.length === 0 && isLocalBaseUrl(provider.baseUrl)) {
    return [{ id: "local", apiKeyEnv: "", enabled: true }]
  }
  return present
}

/**
 * Собирает «view» провайдера с конкретной моделью и ключом — этого достаточно
 * адаптерам llm-client (они читают provider.model / provider.apiKeyEnv). Так
 * ротация не требует менять адаптеры.
 */
export function buildProviderView(provider: LLMProvider, model: ProviderModel, key: ProviderKey): LLMProvider {
  return {
    ...provider,
    model: model.id,
    apiKeyEnv: key.apiKeyEnv,
    apiKey: key.apiKey,
    capabilities: {
      ...provider.capabilities,
      vision: model.vision ?? provider.capabilities.vision,
      outputFloor:model.outputFloor ?? provider.capabilities.outputFloor,
      qualityCeilingTokens:model.qualityCeilingTokens ?? provider.capabilities.qualityCeilingTokens,
      serverCompaction:model.serverCompaction,
      exactCount:model.exactCount ?? provider.capabilities.exactCount,
      cacheTtlSeconds:model.cacheTtlSeconds ?? provider.capabilities.cacheTtlSeconds,
      contextManagement:{...provider.capabilities.contextManagement,toolClearing:model.toolClearing,thinkingClearing:model.thinkingClearing},
      maxOutputTokens: model.maxOutputTokens ?? provider.capabilities.maxOutputTokens,
      maxContextTokens: model.contextTokens ?? provider.capabilities.maxContextTokens,
    },
    // Per-model переопределения таймаута/rpm: адаптеры и троттлинг читают
    // view.limits, поэтому override здесь делает их эффективными в рантайме
    // (при отсутствии — наследуются провайдер-уровневые значения).
    limits: {
      ...provider.limits,
      requestTimeoutMs: model.requestTimeoutMs ?? provider.limits.requestTimeoutMs,
      // Д34: троттлинг берёт минутный лимит из того же `declaredLimits`, что и
      // пейсер профиля. Прежде здесь читалось отдельное поле `model.rpm`, и два
      // механизма могли работать по разным числам: у Groq троттлинг держал 30 из
      // `model.rpm`, а пейсер вообще молчал, потому что RPM в заголовках не
      // приходит и в профиль не попадал. Теперь источник один.
      rpm: model.declaredLimits?.rpm ?? provider.limits.rpm,
    },
    pricing: model.pricing?.source === "models.dev" && provider.pricing.source === "manual" ? provider.pricing : model.pricing ?? provider.pricing,
  }
}

/** localhost/127.* baseUrl не требует ключа (LM Studio / Ollama / vLLM). */
export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname
    return host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1"
  } catch {
    return false
  }
}

/**
 * Возвращает секрет ключа: сначала сырой `apiKey` (введён оператором напрямую),
 * иначе значение env-переменной `apiKeyEnv`. Никогда не логируется.
 */
export function resolveApiKey(provider: LLMProvider): string | null {
  if (provider.apiKey && provider.apiKey.trim()) return provider.apiKey.trim()
  if (!provider.apiKeyEnv) return null
  const value = process.env[provider.apiKeyEnv]
  return typeof value === "string" && value.trim() ? value.trim() : null
}
