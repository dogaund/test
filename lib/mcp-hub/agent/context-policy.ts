import { compactionHeadroom, summaryCostUsd, upperQuantile, type BudgetSnapshot } from './context-budget'
import type { ProviderCapabilities } from '../delegate/types'
import type { TokenEconomySettings } from './token-economy-settings'
import { ARRIVAL_CAPS, THRESHOLD_CURVES, type ArrivalCaps, type ThresholdCurve } from './core/policy/table'
import type { ContextMode } from './core/policy/mode'
export type ServerCompaction = 'anthropic-on-demand' | 'anthropic-threshold' | 'openai-inline' | 'openai-endpoint' | null
export interface ModelContextCapabilities {
  qualityCeilingTokens?: number
  cacheTtlSeconds?: number
  serverCompaction?: ServerCompaction
  serverCompactionDegradedUntil?: number
  pricing?: ProviderCapabilities['pricing']
}
export interface ContextStats { growths?: number[]; fixedTokens?: number; lastRequestAt?: number; now?: number; settings?: Partial<TokenEconomySettings>; /** Срок жизни фактически запрошенного кэша; явный capabilities.cacheTtlSeconds важнее. */ cacheTtlSeconds?: number; /** ТЗ-5 (Break-Even): сумма токенов устаревших чтений/перекрытых логов — маскировать раньше порога T, когда объём окупает перезапись хвоста. */ staleTokens?: number; /** c14 (V1, аудит c13): живая экономика кэша ЭТОГО провайдера (мультипликаторы чтения/записи, вероятность попадания, горизонт запросов). Без него — документированный дефолт c13 (Anthropic-подобный: 0.1/1.0, тёплый кэш, K=3). */ staleEcon?: Partial<StaleEconomics>; /** ARCH7 §3.3 (этап 7.6): размер контекста сразу после прошлой компакции (сохранённый префикс) — порог по росту после компакции. */ retainedAfterCompaction?: number }
export interface ContextPolicyResult { L: number; T: number; R: number; B: number; H: number; C: number; S: number; tailBudget: number; owner: 'provider' | 'local'; coldCache: boolean; staleMasking: boolean; shouldCompact: boolean; constrained?: boolean; reason: ContextReason; /** c14 (V1): экономика маскирования устаревших чтений, выведенная из профиля провайдера (для compactionPaysOff). */ staleEcon?: StaleEconomics }
export type ContextReason = 'physical' | 'cold-cache' | 'stale-masking' | 'threshold' | 'none'
export const REASON_LABEL: Record<ContextReason, string> = { physical: 'физика', 'cold-cache': 'холодный кэш', 'stale-masking': 'маскирование устаревших чтений', threshold: 'порог', none: 'нет' }
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(Math.min(min, max), value))
/**
 * ARCH6 §4.2: кривая порогов приходит ДАННЫМИ (строка таблицы политики,
 * core/policy/table.ts); формула одна для всех режимов. Имя кривой
 * (ContextMode) — сокращение для таблицы THRESHOLD_CURVES.
 */
export function ContextPolicy(snapshot: BudgetSnapshot, capabilities: ModelContextCapabilities, curveOrMode: ThresholdCurve | ContextMode, stats: ContextStats = {}): ContextPolicyResult {
  const curve = typeof curveOrMode === 'string' ? THRESHOLD_CURVES[curveOrMode] : curveOrMode
  const L = snapshot.inputLimit, settings = stats.settings
  const costTrigger = curve.costTrigger
  const C = settings?.resultTokens && settings.resultTokens > 0 ? Math.min(settings.resultTokens, L) : Math.min(L, clamp(curve.resultShare * L, curve.resultMin, curve.resultMax))
  const growths = stats.growths ?? [], G90 = growths.length >= 3 ? upperQuantile(growths, .9) : Math.max(C, 8000)
  const requestedS = Math.max(1, G90, C)
  const F = stats.fixedTokens ?? 0
  const S = Math.min(requestedS, Math.max(1, requestedS >= L - F ? Math.floor((L - F) / 4) : L - 1))
  const mean = growths.length ? growths.reduce((sum, n) => sum + n, 0) / growths.length : S
  const Q = capabilities.qualityCeilingTokens ?? (L <= 160000 ? L : L <= 400000 ? Math.max(160000, .75 * L) : Math.max(300000, .5 * L))
  const Tmin = Math.min(L - S, Math.max(50000, F + 4 * S))
  const manual = settings?.thresholdMode === 'manual'
  const base = F + 2 * S
  const Rmin = base + 8000 <= 32000 ? base + 8000 : base / .75 <= 240000 ? base / .75 : base + 60000
  const priced = capabilities.pricing?.cacheWritePer1M !== undefined && capabilities.pricing?.cacheReadPer1M !== undefined
  // Порог economy выводится из стоимости: потолок качества Q на окне 1M допускал бы контекст в 500k на каждый запрос.
  const Rfloor = Math.min(Rmin, L - 2 * S)
  const Hstar = priced ? compactionHeadroom(0, mean, Rfloor, capabilities.pricing, summaryCostUsd(Rfloor + 2 * S, capabilities.pricing)) : Math.max(.35 * Q, 4 * S)
  const Teco = Math.min(Q, L - 2 * S, Math.max(Tmin, Rfloor + Hstar))
  let T = Math.max(0, costTrigger ? clamp(manual ? L * (settings.triggerPercent ?? 70) / 100 : Teco, Tmin, L - S) : Math.min(Q, L - S))
  // c14 (V1, аудит c13): квотное давление TPM для бесплатных/узких провайдеров
  // (строка «T_eco слепа при freeTokens» таблицы порогов). Treq — выученный
  // минутный лимит (заголовки x-ratelimit-tpm → options.requestLimit). Пачка из
  // kRem оставшихся запросов хода обязана вписаться в ~78% минутного окна,
  // иначе третий-четвёртый запрос ловит 429 и ход простаивает в backoff.
  // Потолок не опускается ниже базы F+2S: ниже неё сжатие уже не поможет.
  if (costTrigger && typeof snapshot.Treq === "number" && snapshot.Treq > 0) {
    const expectedCalls = Math.max(1, stats.staleEcon?.kRem ?? STALE_MASK_K_REM)
    T = Math.min(T, Math.max(base, Math.floor(.78 * snapshot.Treq / expectedCalls)))
  }
  const economicHeadroom = priced ? compactionHeadroom(0, mean, Rfloor, capabilities.pricing, summaryCostUsd(T, capabilities.pricing)) : Math.max(.35 * T, 4 * S)
  const H = curve.economicHeadroom ? economicHeadroom : Math.min(.5*T,Math.max(priced ? compactionHeadroom(snapshot.deficit, mean, snapshot.estimatedInput, capabilities.pricing) : economicHeadroom, .15 * L, 3 * S))
  const desired = curve.manualTarget && manual ? L * (settings.targetPercent ?? 40) / 100 : T - H
  const upper = Math.max(0, curve.upperShare !== null ? curve.upperShare * T : T - 1)
  const constrained = requestedS >= L || (curve.retainFloor === 'rmin' ? Rmin > upper : desired < 0)
  // If minimum retained data cannot fit the formula, preserve the physical ceiling and report it explicitly.
  const R = Math.floor(clamp(desired, Math.min(curve.retainFloor === 'rmin' ? Rmin : F, upper), upper))
  const tailBudget = clamp(.25 * R, 8000, 60000)
  const B = Math.min(T, Math.max(R + S, T - 3 * S))
  const now = stats.now ?? Date.now(), coldCache = !!stats.lastRequestAt && now - stats.lastRequestAt > (capabilities.cacheTtlSeconds ?? stats.cacheTtlSeconds ?? 300) * 1000
  const physical = snapshot.estimatedInput + S > L
  // ТЗ-5 (Cold-Cache Opportunism): при мёртвом кэше (пауза > TTL) перезапись
  // префикса бесплатна — эконом-режим сжимает уже выше целевого R, не дожидаясь
  // порога T; quality остаётся у потолка качества (консервативно).
  const cold = coldCache && snapshot.estimatedInput > (curve.coldAbove === 'retained' ? Math.max(R, F + S) : .85 * T)
  // ТЗ-5 (Break-Even, идея 2 аудита): устаревшие чтения/перекрытые логи
  // схлопываются ДО порога T, когда их объём окупает однократную перезапись
  // хвоста: перезапись стоит ~0.9×суффикс, экономит ~0.9×stale на КАЖДОМ
  // следующем запросе — при 2–3 оставшихся запросах окупается stale ≥ ~0.3×входа;
  // с запасом берём 20% входа, пол 4k (мелкий контекст) и потолок 12k (большой).
  const staleTokens = stats.staleTokens ?? 0
  const staleMasking = staleTokens > 0 && staleTokens >= clamp(.2 * snapshot.estimatedInput, 4000, 12000)
  // c14 (V1, аудит c13): экономика маскирования — из живого профиля провайдера.
  // pHit=0 при холодном кэше (включая свитч модели — дефект 3) или отсутствии
  // кэша: перезапись бесплатна, устаревшие чтения чистятся без порога.
  const staleEcon: StaleEconomics = {
    kRem: stats.staleEcon?.kRem ?? STALE_MASK_K_REM,
    readMult: stats.staleEcon?.readMult ?? .1,
    writeMult: stats.staleEcon?.writeMult ?? 1,
    pHit: stats.staleEcon?.pHit ?? (coldCache ? 0 : 1),
  }
  // ARCH7 §3.3 (этап 7.6, Codex body_after_prefix): порог по росту после
  // компакции. Если прошлая компакция оставила больше цели R (защищённый
  // префикс не ужимается), порог считается от сохранённого префикса: сжимать,
  // когда тело ПОСЛЕ него выросло на запас T − R (не меньше S). Иначе префикс
  // занимал бы весь бюджет и компакция шла бы снова и снова. Жёсткий предел
  // окна (physical) действует всегда.
  const retained = stats.retainedAfterCompaction
  const threshold = retained !== undefined && retained > R
    ? snapshot.estimatedInput - retained >= Math.max(S, T - R)
    : snapshot.estimatedInput >= T
  const shouldCompact = physical || cold || staleMasking || threshold
  const owner = shouldCompact && capabilities.serverCompaction && (capabilities.serverCompactionDegradedUntil ?? 0) <= now && settings?.compactionEngine !== 'local' ? 'provider' : 'local'
  // ТЗ-АРХ-1 (A-05, §3.4): ЖЁСТКИЙ порядок приоритета причин —
  // physical > threshold > cold-cache > stale-masking > none.
  // Раньше staleMasking стоял раньше threshold и ЗАТЕНЯЛ превышение порога T:
  // цикл считал, что «достаточно маскирования», контекст продолжал расти
  // до физического переполнения. Вечный инвариант: estimatedInput >= T
  // НИКОГДА не диагностируется как 'stale-masking'.
  return { L, T: Math.floor(T), R, B: Math.floor(B), H: Math.ceil(H), C: Math.floor(C), S: Math.ceil(S), tailBudget: Math.floor(tailBudget), owner, coldCache, staleMasking, shouldCompact, constrained, reason: physical ? 'physical' : threshold ? 'threshold' : cold ? 'cold-cache' : staleMasking ? 'stale-masking' : 'none', staleEcon }
}
export const compactionPaysOff = (policy: ContextPolicyResult, before: number, after: number, suffixTokens?: number) => before + policy.S > policy.L || policy.coldCache || (policy.staleMasking
  // ТЗ-5 (c13, C12-5 аудита + новация «Suffix-Cost Tail-First»): раньше
  // staleMasking принимал сжатие БЕЗУСЛОВНО — замена мелкого устаревшего
  // чтения в начале 80k-префикса сбрасывала кэш всего суффикса ради
  // экономии сотен токенов (переплата в десятки раз).
  //
  // c14 (V1, аудит c13, дефект 5): константы Anthropic (0.1/0.9) больше не
  // зашиты. Экономика выводится из профиля провайдера через dynamicStalePayoff:
  // экономия = убранное × K_rem × (pHit·α_read + (1−pHit)) на оставшихся
  // запросах, штраф = pHit × max(0, α_write − α_read) × суффикс. Без кэша
  // (NVIDIA/Groq/Cerebras/vLLM: mode='none') и на свитче модели pHit=0 —
  // перезапись бесплатна, чистка идет всегда; на OpenAI (0.5/1.0) порог
  // окупаемости — 0.33×суффикса вместо 3×суффикса; на Anthropic 1h
  // (α_write=2.0) часовой префикс строго защищён.
  ? dynamicStalePayoff(before - after, suffixTokens ?? 0, policy.staleEcon ?? DEFAULT_STALE_ECONOMICS)
  : false) || before - after >= Math.max(policy.H, .2 * policy.T)

/** ТЗ-5 (c13): горизонт планирования окупаемости stale-masking — сколько
 *  запросов хода ещё предположительно осталось после обнаружения
 *  устаревшего чтения. Консервативная оценка 3 (типичный остаток после
 *  обнаружения — несколько запросов на закрытие задачи); больше — агрессивнее
 *  маскирование, меньше — строже к перезаписи кэша. */
const STALE_MASK_K_REM = 3

/** c14 (V1, аудит c13): физико-экономическая модель окупаемости маскирования
 *  устаревших чтений. Все пороги Suffix-Cost выводятся из четырёх живых
 *  параметров эндпоинта вместо зашитых констант Anthropic.
 *
 *  - readMult (α_read): цена чтения кэша в долях базовой входной цены
 *    (Anthropic 0.1, OpenAI 0.5, без кэша 1.0);
 *  - writeMult (α_write): цена записи кэша (Anthropic 5m 1.25 / 1h 2.0,
 *    OpenAI 1.0, без кэша перезапись ничего не стоит); 
 *  - pHit: вероятность, что префикс ещё в кэше на следующих запросах;
 *    0 при mode='none' и на свитче модели — перезапись бесплатна;
 *  - kRem: горизонт — сколько платных запросов ещё предстоит (динамика:
 *    открытые задачи×2, +3 после сбоя, кламп 1..8).
 *
 *  Дефолт (DEFAULT_STALE_ECONOMICS) побайтово совпадает с формулой c13
 *  (0.1×K×убранное ≥ 0.9×суффикса) — вызывающие стороны без профиля
 *  провайдера сохраняют прежнее поведение. */
export interface StaleEconomics { kRem: number; readMult: number; writeMult: number; pHit: number }
export const DEFAULT_STALE_ECONOMICS: StaleEconomics = { kRem: STALE_MASK_K_REM, readMult: .1, writeMult: 1, pHit: 1 }
export function dynamicStalePayoff(removed: number, suffix: number, econ: StaleEconomics): boolean {
  const unitSave = econ.kRem * (econ.pHit * econ.readMult + (1 - econ.pHit))
  const unitRewrite = econ.pHit * Math.max(0, econ.writeMult - econ.readMult)
  return removed * unitSave >= suffix * unitRewrite
}
/** Точный countTokens нужен у порога: окно T−2S…L, периодически, и для Anthropic — в пределах ±10% от T. */
export function needsExactCount(estimate: number, policy: Pick<ContextPolicyResult, 'T' | 'S' | 'L'>, iteration: number, hostname: string): boolean {
  if (estimate >= policy.T - 2 * policy.S && estimate <= policy.L || iteration % 20 === 19) return true
  return hostname === 'api.anthropic.com' && Math.abs(estimate - policy.T) < .1 * policy.T
}
export const TASK_TOOL_PREFIX = 'tasks__'
export const NOTES_TOOL_PREFIX = 'notes__'

export type ArrivalKind = 'command' | 'file' | 'browser' | 'text'
/** Кап при поступлении: min(кап типа, C). Явная настройка resultTokens пользователя приоритетнее.
 *  Капы по видам — строка таблицы политики (ARCH6 §4.2, core/policy/table.ts). */
export function arrivalCap(policy: ContextPolicyResult, kind: ArrivalKind, capsOrMode: ArrivalCaps | ContextMode, settings?: { resultTokens?: number }): number {
  if (settings?.resultTokens && settings.resultTokens > 0) return Math.min(settings.resultTokens, policy.L)
  const caps = typeof capsOrMode === 'string' ? ARRIVAL_CAPS[capsOrMode] : capsOrMode
  return Math.max(1000, Math.min(policy.C, caps[kind]))
}
/** list/json/text → text; браузерные инструменты определяются ещё и по имени. */
export function toArrivalKind(kind: 'command' | 'file' | 'list' | 'text' | 'json' | 'browser', toolName: string): ArrivalKind {
  if (kind === 'command' || kind === 'file' || kind === 'browser') return kind
  return /browser|playwright|puppeteer|chrome/i.test(toolName) ? 'browser' : 'text'
}
