import type { ChatMessage } from "../../protocol"
import type { ContextPolicyResult, StaleEconomics } from "../context-policy"
import { dynamicStalePayoff } from "../context-policy"
import { sourceId } from "../summary-selection"

/**
 * ТЗ-АРХ-1, Столп 2 (§3.4): ContextCompactionFSM — ЕДИНАЯ машина решений
 * компакции для `agent/session.ts` и `delegate/worker.ts`.
 *
 * Диаграмма состояний (§3.4):
 *
 *   EVALUATE_POLICY (1 расчёт ContextPolicy на итерацию — см. инвариант 1)
 *     │ приоритет причин ЖЁСТКИЙ: physical > threshold > cold-cache >
 *     │ stale-masking > none (фикс A-05 в context-policy.ts)
 *     ▼
 *   ┌─ NOOP             кэш цел, ничего не делаем
 *   ├─ STALE_MASK_ONLY  терминальное: losslessOnly + staleAllow, LLM-фолбэк
 *   │                   архитектурно невозможен (фикс A-03, §3.5.2)
 *   ├─ BG_APPLY         готовая фоновая сводка; окупаемость проверяется
 *   │                   ПОСЛЕ attachWorkingSet (фикс B-02, §3.5.3)
 *   ├─ PROVIDER_COMPACT серверная компакция (Anthropic/OpenAI) с фолбэком LOCAL
 *   ├─ LOCAL_COMPACT    compactPhysically (AST-скелет, suffix-cost)
 *   └─ EMERGENCY_DIGEST до 2 проходов с конца при всё ещё !fits (фикс A-04)
 *
 * Модуль содержит ТОЛЬКО чистые решения; побочные эффекты (запись в
 * транскрипт, архив, журнал) остаются у вызывающих оркестраторов. Это
 * исключает повторное расхождение копий логики (§1.2, находка 1).
 */

/** Действие FSM на итерацию. */
export type CompactionAction =
  | "NOOP"
  | "STALE_MASK_ONLY"
  | "BG_APPLY"
  | "PROVIDER_COMPACT"
  | "LOCAL_COMPACT"
  | "EMERGENCY_DIGEST"

export interface CompactionDecision {
  action: CompactionAction
  reason: ContextPolicyResult["reason"]
  /** STALE_MASK_ONLY: только lossless-стадии (дубликаты + stale-reads). */
  losslessOnly: boolean
  /**
   * LLM-фолбэк (summarizeMiddle / optimizeMessages) разрешён ТОЛЬКО при
   * reason threshold/physical ИЛИ фактическом переполнении (context-400 /
   * preflight-hard — физика по факту). Инвариант §3.5.2 и 9: никогда при
   * stale-masking, никогда при cold-cache.
   */
  llmFallbackAllowed: boolean
  /**
   * Терминальное состояние: после (не)принятия результата переход в
   * COMMIT_AND_EMIT_METRICS безусловно — даже при отказе окупаемости.
   */
  terminal: boolean
}

/**
 * EVALUATE_POLICY → действие. Вызывается ровно 1 раз на итерацию после
 * единственного расчёта ContextPolicy.
 *
 * @param policy  результат ContextPolicy (приоритет причин уже зафиксирован)
 * @param opts.fits        помещается ли запрос в окно по оценке budget.snapshot
 * @param opts.hardOverflow фактическое переполнение: HTTP 400/413 window или
 *                          preflight-hard (воркер) — физика по факту
 * @param opts.backgroundReady есть ли ГОТОВАЯ фоновая сводка (BG_APPLY
 *                             проверяет окупаемость после attachWorkingSet)
 */
export function decideCompaction(
  policy: ContextPolicyResult,
  opts: { fits: boolean; hardOverflow?: boolean; backgroundReady?: boolean },
): CompactionDecision {
  const hardOverflow = opts.hardOverflow === true
  // ТЗ-АРХ-3 (P0-6b): байтовое/картиночное переполнение (snapshot.fits ===
  // false) — та же физика по факту, что и HTTP 400/413: STALE_MASK_ONLY
  // больше не блокирует спасительную компакцию, когда запрос реально не
  // помещается в окно.
  const mustFit = hardOverflow || opts.fits === false
  // Инвариант 2 (§3.5.2): stale-masking — терминальная ветка. Ни при каком
  // отказе окупаемости исполнение не проваливается в LLM-суммаризацию.
  if (policy.reason === "stale-masking" && !mustFit) {
    return { action: "STALE_MASK_ONLY", reason: policy.reason, losslessOnly: true, llmFallbackAllowed: false, terminal: true }
  }
  // Инвариант 9 (§3.5.9): расширенный локальный фолбэк воркера разрешён
  // только при threshold/physical (и физике по факту) — никогда при soft.
  const llmFallbackAllowed = policy.reason === "threshold" || policy.reason === "physical" || mustFit
  if (!policy.shouldCompact && !mustFit) {
    return { action: "NOOP", reason: policy.reason, losslessOnly: false, llmFallbackAllowed: false, terminal: true }
  }
  if (opts.backgroundReady === true && policy.reason !== "stale-masking") {
    // BG_APPLY: кандидат проверяется вызывающим на окупаемость ПОСЛЕ
    // attachWorkingSet (фикс B-02) — здесь только выбор ветки.
    return { action: "BG_APPLY", reason: policy.reason, losslessOnly: false, llmFallbackAllowed, terminal: false }
  }
  return {
    action: policy.owner === "provider" ? "PROVIDER_COMPACT" : "LOCAL_COMPACT",
    reason: policy.reason,
    losslessOnly: false,
    llmFallbackAllowed,
    terminal: false,
  }
}

/**
 * Suffix-Cost фильтр маскируемых устаревших чтений (STALE_MASK_ONLY).
 * Единая реализация для session.ts и delegate/worker.ts (прежде — две
 * расходящиеся копии, §5 карта устранения дублирования).
 *
 * Кандидаты сортируются ОТ КОНЦА (хвостовые крупные перекрывают суффикс
 * дешевле глубинных мелких); чтение маскируется, если перезапись бесплатна
 * (нет кэша / холодный свитч) или окупается по dynamicStalePayoff.
 *
 * @returns staleAllow — множество sourceId, разрешённых к маскированию;
 *          staleTokens — суммарный объём разрешённых (для ContextPolicy).
 */
export function computeStaleAllow(input: {
  messages: readonly ChatMessage[]
  candidateIds: readonly string[]
  countMessage: (message: ChatMessage) => number
  freeRewrite: boolean
  staleEcon: StaleEconomics
  /**
   * ARCH7 §3.3 (этап 7.6, X1 — методика mask-batches): маскирование пачками —
   * заглушки ставятся, когда окупаемых устаревших результатов накопилось не
   * меньше clearAtLeast токенов (аналог clear_at_least у Anthropic). При
   * бесплатной перезаписи (холодный кэш, кэша нет) пачка не нужна. 0 — по одному.
   */
  clearAtLeast?: number
}): { staleAllow: Set<string>; staleTokens: number } {
  const { messages, candidateIds, countMessage, freeRewrite, staleEcon } = input
  const staleAllow = new Set<string>()
  let staleTokens = 0
  const suffixAfter = new Array<number>(messages.length + 1).fill(0)
  for (let index = messages.length - 1; index >= 0; index--) suffixAfter[index] = suffixAfter[index + 1] + countMessage(messages[index]!)
  // ТЗ-АРХ-4-АУДИТ (P2-04): индекс позиций по sourceId строится ОДИН раз —
  // раньше findIndex звался из компаратора сортировки и из тела цикла
  // (O(n·m·log m) поисков на каждой итерации горячего пути компакции).
  const indexById = new Map<string, number>()
  for (let index = 0; index < messages.length; index++) {
    const id = sourceId(messages[index]!)
    if (!indexById.has(id)) indexById.set(id, index)
  }
  let maskedTail = 0
  for (const id of [...candidateIds].sort((a, b) => (indexById.get(b) ?? -1) - (indexById.get(a) ?? -1))) {
    const index = indexById.get(id)
    if (index === undefined) continue
    const removed = countMessage(messages[index]!)
    const suffix = Math.max(0, suffixAfter[index + 1]! - maskedTail)
    if (freeRewrite || dynamicStalePayoff(removed, suffix, staleEcon)) {
      staleAllow.add(id)
      staleTokens += removed
      maskedTail += removed
    }
  }
  if (!freeRewrite && (input.clearAtLeast ?? 0) > 0 && staleTokens < (input.clearAtLeast ?? 0)) return { staleAllow: new Set<string>(), staleTokens: 0 }
  return { staleAllow, staleTokens }
}
