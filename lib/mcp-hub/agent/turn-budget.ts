/** ТЗ-АРХ-1 (§3.9): строгий TurnEndReason — невозможно «забыть» терминальный
 * исход: finishRun требует endReason обязательным параметром (TypeScript
 * запрещает вызов без него — баги A-08/B-08 ловятся компилятором). */
export type TurnEndReason =
  | "final" // обычное завершение
  | "persist-satisfied" // подтверждённое завершение в persistMode
  | "plan-ready" // готов план (planMode)
  | "aborted" // отменено пользователем
  | "persist-cap" // TERMINAL: исчерпаны пробы хода
  | "persist-stuck" // TERMINAL: повторы / без инструментов
  | "loop-guard" // TERMINAL: зацикливание
  | "tool-fail-cap" // TERMINAL: серия отказов инструментов без замены в пуле
  | "budget" // TERMINAL: исчерпан turnInputBudget
  | "recovery-stuck" // TERMINAL: незакрытое прерванное действие
  | "iteration-limit" // достигнут maxIterations (может продолжаться)
  | "transient-error" // 429 / 5xx / сеть (ретрай без расхода persistKicks)
  | "fatal-error" // TERMINAL: неисправимая ошибка конфигурации/провайдера
  | "error" // прочая ошибка (легаси-значение: без классификации)
  | "timeout" // таймаут хода
  | "goal-blocked" // TERMINAL (V39-01/03): цель заблокирована/нужна санкция — модель сама не исправит

const ECONOMY_BUDGET_FLOOR = 300_000
const ECONOMY_BUDGET_MEDIAN_FACTOR = 20
const QUALITY_BUDGET = 2_000_000
const BUDGET_WARN_SHARE = 0.8

export function median(values: number[]): number {
  const sorted = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b)
  if (!sorted.length) return 0
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * Бюджет входных токенов на ход (ТЗ 1.4). Проектная настройка сильнее;
 * по умолчанию при адаптивном бюджете (строка политики turnBudget=median, E):
 * max(300 000, 20 × медиана входа на запрос), при фиксированном (Q): 2 000 000.
 */
export function resolveTurnInputBudget(input: { configured?: number | null; adaptive: boolean; requestInputs?: number[] }): number {
  const { configured, adaptive, requestInputs } = input
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) return Math.floor(configured)
  if (!adaptive) return QUALITY_BUDGET
  return Math.max(ECONOMY_BUDGET_FLOOR, ECONOMY_BUDGET_MEDIAN_FACTOR * Math.ceil(median(requestInputs ?? [])))
}

export type BudgetState = "ok" | "warn" | "stop"

export function budgetState(used: number, budget: number): BudgetState {
  if (used >= budget) return "stop"
  if (used >= budget * BUDGET_WARN_SHARE) return "warn"
  return "ok"
}

export function budgetWarningNote(used: number, budget: number): string {
  const left = Math.max(0, budget - used)
  // Ревью c4 (P1, «служебные заметки»): явная разметка служебного характера
  // вставки — слабые модели принимали голую user-заметку за новую просьбу.
  return `[служебное уведомление хаба, не запрос пользователя — отвечать на него не нужно] Бюджет хода: осталось ${left} входных токенов из ${budget}. Заверши задачу сейчас или спроси пользователя, как продолжать.`
}

export function budgetStopText(used: number, budget: number): string {
  return `Ход остановлен по бюджету входных токенов (${used} из ${budget}). Состояние задач сохранено; продолжите следующим сообщением.`
}

export { MARATHON_HINT_ITERATIONS } from "../defaults/agent-limits"

export function marathonHintNote(iterations: number, usedInputTokens?: number, canDelegate = false): string {
  const tokens = typeof usedInputTokens === "number" && Number.isFinite(usedInputTokens) && usedInputTokens > 0
    ? `, суммарно ~${usedInputTokens} входных токенов`
    : ""
  const delegation = canDelegate
    ? " Если данных не хватает — назови, чего именно не хватает, и добери это ОДНИМ делегированием (разведка — delegate_explore, команды и массовые правки — hub__delegate), а не серией прямых чтений и команд."
    : " Если данных не хватает — определи единственное недостающее действие и выполни его, не повторяя уже сделанных проверок."
  return `[служебное уведомление хаба, не запрос пользователя — отвечать на него не нужно] Ход длится уже ${iterations} итераций${tokens} — это заметно дольше типичного успешного решения. Оцени достаточность: если собранного хватает для ответа — завершай ход; не добывай факты «про запас».${delegation}`
}

/* ------------------------------------------------------------------------- *
 * ТЗ-АРХ-2 (§3.4): итерационные пределы хода (бюджет/марафон) — единая
 * точка решения (перенесено из головы цикла session.ts).
 * ------------------------------------------------------------------------- */

/** Действие по пределам итерации: остановка / предупреждение / ничего. */
export function checkTurnLimits(input: {
  used: { weightedWorkingInputIncomplete?: boolean; weightedWorkingInputTokens?: number | null; inputTokens: number }
  budget: number
  marathonAt: number
  iteration: number
  marathonHinted: boolean
  budgetWarned: boolean
  canDelegate: boolean
}): { stop?: { text: string; usage: number; budget: number }; budgetNote?: string; marathonNote?: string } {
  const used = input.used.weightedWorkingInputIncomplete ? null : input.used.weightedWorkingInputTokens
  const consumed = used ?? input.used.inputTokens
  const state = budgetState(consumed, input.budget)
  if (state === "stop") {
    return { stop: { text: budgetStopText(consumed, input.budget), usage: consumed, budget: input.budget } }
  }
  const result: { budgetNote?: string; marathonNote?: string } = {}
  if (state === "warn" && !input.budgetWarned) {
    result.budgetNote = budgetWarningNote(consumed, input.budget)
  }
  if (input.marathonAt > 0 && input.iteration >= input.marathonAt && !input.marathonHinted) {
    result.marathonNote = marathonHintNote(input.iteration, consumed, input.canDelegate)
  }
  return result
}
