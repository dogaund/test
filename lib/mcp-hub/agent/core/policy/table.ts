/**
 * ARCH6 §4.2: ОДНА таблица различий режимов.
 *
 * Код ядра читает поля этих строк («какой кап», «какие стадии», «только
 * чтение»), а не режим: слово economy/plan/persist знает только этот
 * каталог (гард R16). Изменение любого числа видно в снимке
 * tests/policy-matrix.snapshot.json.
 *
 * Источники чисел — в комментариях строк (замеры бенча и решения ТЗ).
 */
import type { ArrivalKind } from "../../context-policy"
import type { ContextMode } from "./mode"

/**
 * Кривая порогов сжатия (ContextPolicy). Поля — ровно те развилки формулы,
 * которыми различаются режимы; сама формула живёт в context-policy.ts.
 */
export interface ThresholdCurve {
  /** C — кап результата: clamp(share·L, min, max) (если пользователь не задал resultTokens). */
  readonly resultShare: number
  readonly resultMin: number
  readonly resultMax: number
  /** T из стоимости (T_eco, ручной triggerPercent, квотное давление TPM) вместо потолка качества min(Q, L−S). */
  readonly costTrigger: boolean
  /** H — экономический запас (окупаемость сводки) вместо адаптивного max(…, 0.15L, 3S). */
  readonly economicHeadroom: boolean
  /** Цель R из ручного targetPercent при thresholdMode=manual. */
  readonly manualTarget: boolean
  /** Верх цели R: share·T (null — T−1). */
  readonly upperShare: number | null
  /** Низ цели R: базовый минимум Rmin (сохраняемые данные) или только F. */
  readonly retainFloor: "rmin" | "fixed"
  /** Холодный кэш сжимает выше max(R, F+S) (retained) или выше 0.85·T (ceiling). */
  readonly coldAbove: "retained" | "ceiling"
}

export const THRESHOLD_CURVES: Readonly<Record<ContextMode, ThresholdCurve>> = Object.freeze({
  // Потолок качества: сжатие только у физики/потолка Q, большие капы результатов.
  quality: Object.freeze({ resultShare: 0.12, resultMin: 16000, resultMax: 48000, costTrigger: false, economicHeadroom: false, manualTarget: false, upperShare: null, retainFloor: "fixed", coldAbove: "ceiling" } as const),
  // Порог из стоимости (c13–c14), цель ≤ 0.6·T, холодный кэш сжимает до цели.
  economy: Object.freeze({ resultShare: 0.05, resultMin: 6000, resultMax: 20000, costTrigger: true, economicHeadroom: true, manualTarget: true, upperShare: 0.6, retainFloor: "rmin", coldAbove: "retained" } as const),
})

/** Капы поступления результатов по виду (min с C политики). */
export type ArrivalCaps = Readonly<Record<ArrivalKind, number>>

export const ARRIVAL_CAPS: Readonly<Record<ContextMode, ArrivalCaps>> = Object.freeze({
  quality: Object.freeze({ command: 8000, file: 25000, browser: 4000, text: 12000 }),
  // ТЗ-3 (B9): file 18000 — типовой модуль входит с первого чтения;
  // command 4500 (шум консоли режет bash-filter), text 8000.
  economy: Object.freeze({ command: 4500, file: 18000, browser: 3000, text: 8000 }),
})

/** Строка контекстной оси (без наложения экспериментов — его делает buildPolicy). */
export interface ContextRow {
  readonly curve: ThresholdCurve
  readonly arrivalCaps: ArrivalCaps
  /** Автоматический Phase Checkpoint на границе хода (E-04), если включена методика. */
  readonly phaseCheckpoint: boolean
  /** Стадия экономии (дедуп повторов, чистка результатов) при входе выше цели R. */
  readonly economyStage: boolean
  /** Автоматические представления контекста (сохранение/восстановление, авто-сводки видимы). */
  readonly automaticViews: boolean
  /** Компактные схемы инструментов хаба. */
  readonly compactToolSchemas: boolean
  /** Аренда без оценки размера, если ничто не вмещает запрос (сжатие уместит). */
  readonly undersizedLeaseFallback: boolean
  /** Мягкий бюджет хода: фиксированный или по медиане запросов. */
  readonly turnBudget: "fixed" | "median"
  /** Метрики экономии запроса (сэкономлено/переписано) пишутся в журнал. */
  readonly economyMetrics: boolean
  /** Делегированная задача получает флаг экономии (agent_token_economy). */
  readonly delegateEconomy: boolean
  /** Предпросмотр запроса показывает план экономии и применяет исключения пользователя. */
  readonly previewEconomy: boolean
  /**
   * ARCH7 §3.3 (этап 7.6): маскирование устаревших результатов пачками — не
   * меньше стольких токенов за раз (аналог clear_at_least у Anthropic; 8K по
   * ТЗ). Действует под методикой mask-batches (X1), иначе 0 — по одному.
   */
  readonly clearAtLeast: number
}

/** ARCH7 §3.3: размер пачки маскирования по умолчанию (clearAtLeast), токены. */
const CLEAR_AT_LEAST_TOKENS = 8000

/**
 * ARCH7 7.3 (§2.4): профиль контекста роли subagent (воркер делегирования).
 *
 * Прежде эти числа жили кодом лестницы К1–К5 в delegate/context-manager.ts и
 * delegate/worker-types.ts; теперь это строка таблицы, а исполняет её общий
 * ContextEngine (core/context-engine-worker.ts). Кривая порогов воркера —
 * строка режима (quality/economy по опции autoCompressHistory), здесь —
 * только то, чем роль отличается.
 */
export interface WorkerContextRow {
  /**
   * Капы СВЕЖЕГО результата инструмента, токены; как у агента, зажаты
   * в [1000, C политики] (arrivalCap). c14 (аудит c13, V4-2): окно воркера занято задачей, а не
   * разведкой — file 14k / command 4k / browser 3k / прочее 6k (у агента в
   * экономии file 18k); добор — через собственный recall. На delegate_explore
   * это −35–55 % расхода квот пула.
   */
  readonly arrivalCaps: ArrivalCaps
  /** Окно эндпоинта (бывшее К4). */
  readonly window: Readonly<{
    /**
     * Запас под ответ при оценке «влезает ли контекст» (доля окна). Единый
     * источник с пре-фильтром ротатора PoolRotator.fits(): жёсткую границу оба
     * обязаны считать одинаково.
     */
    safety: number
    /** Служебный оверхед промпта (system/схемы), токены. */
    systemOverhead: number
    /**
     * Пол эффективного окна (Д76): пороги считаются от min(окно − оверхед,
     * остаток квоты), но не ниже пола — иначе к концу суток сжатие выжимало бы
     * историю в нечитаемый огрызок. Ниже пола — флаг budgetBelowFloor.
     */
    minEffective: number
  }>
  /** Заметка о состоянии задачи (внешняя память, эфемерный <state>). */
  readonly note: Readonly<{
    /** Бюджет заметки для проверки путей выжимки: clamp(share·окно, min, max). */
    budgetShare: number
    budgetMin: number
    budgetMax: number
    /** Эфемерный <state>: ≤ stateShare входного лимита и ≤ stateMax токенов; stateFrame — рамка тегов. */
    stateShare: number
    stateMax: number
    stateFrame: number
    /** c17 (аудит c16, D-10): потолки списков заметки в ОЗУ воркера. */
    toolsUsed: number
    filesChanged: number
    openQuestions: number
    errors: number
    /** Решений дословно; старые сворачиваются в одну строку с бюджетом символов. */
    decisionsKeep: number
    decisionsFoldChars: number
  }>
  /** Выжимка середины истории той же моделью (бывшая ступень 2). */
  readonly summary: Readonly<{
    /** Цель выжимки: clamp(share·R, min, max) токенов. */
    targetShare: number
    targetMin: number
    targetMax: number
    /** Попыток получить выжимку, прошедшую проверку, до скриптового запасного пути. */
    attempts: number
  }>
  /** Проходов сжатия по жёсткой границе в пре-флайте до ContextOverflowError. */
  readonly hardPasses: number
  /** Точный подсчёт токенов провайдером (count_tokens): хосты, период в итерациях, пауза после 429. */
  readonly exactCount: Readonly<{ hosts: readonly string[]; everyIterations: number; cooldownMs: number }>
}

const WORKER_CONTEXT: WorkerContextRow = Object.freeze({
  arrivalCaps: Object.freeze({ file: 14_000, command: 4_000, browser: 3_000, text: 6_000 }),
  window: Object.freeze({ safety: 0.95, systemOverhead: 512, minEffective: 4096 }),
  note: Object.freeze({
    budgetShare: 0.015, budgetMin: 200, budgetMax: 2000,
    stateShare: 0.01, stateMax: 1500, stateFrame: 16,
    toolsUsed: 32, filesChanged: 48, openQuestions: 8, errors: 10,
    decisionsKeep: 6, decisionsFoldChars: 400,
  }),
  summary: Object.freeze({ targetShare: 0.08, targetMin: 1500, targetMax: 12000, attempts: 2 }),
  hardPasses: 2,
  exactCount: Object.freeze({ hosts: Object.freeze(["api.anthropic.com", "api.openai.com"]), everyIterations: 20, cooldownMs: 60_000 }),
})

/** Строки контекстной оси: режимы чата + профиль роли subagent (ARCH7 7.3). */
export type ContextTable = Readonly<Record<ContextMode, ContextRow>> & { readonly worker: WorkerContextRow }

export const CONTEXT_TABLE: ContextTable = Object.freeze({
  quality: Object.freeze({
    curve: THRESHOLD_CURVES.quality, arrivalCaps: ARRIVAL_CAPS.quality,
    phaseCheckpoint: false, economyStage: false, automaticViews: false,
    compactToolSchemas: false, undersizedLeaseFallback: false, turnBudget: "fixed", economyMetrics: false, delegateEconomy: false, previewEconomy: false,
    clearAtLeast: CLEAR_AT_LEAST_TOKENS,
  } as const),
  economy: Object.freeze({
    curve: THRESHOLD_CURVES.economy, arrivalCaps: ARRIVAL_CAPS.economy,
    phaseCheckpoint: true, economyStage: true, automaticViews: true,
    compactToolSchemas: true, undersizedLeaseFallback: true, turnBudget: "median", economyMetrics: true, delegateEconomy: true, previewEconomy: true,
    clearAtLeast: CLEAR_AT_LEAST_TOKENS,
  } as const),
  worker: WORKER_CONTEXT,
})

/** Подписи отказов Phase Checkpoint — порядок проверок как в ToolCatalog (B-05). */
export const PHASE_CHECKPOINT_DENIALS = Object.freeze({
  experimentOff: "Phase Checkpoint выключен (методика phase-checkpoint)",
  needsEconomy: "Phase Checkpoint доступен только в режиме экономии токенов",
  planTurn: "Phase Checkpoint недоступен в режиме плана",
})

/**
 * ARCH6 §3.3: лимиты машины цели — ОДНО место (прежде: goal-lifecycle-fsm.ts
 * и session-utils.ts). Обоснования чисел:
 *  - maxKicks 10 — авто-пинков между настоящими сообщениями пользователя (c17 D-03);
 *  - maxConsecutiveFailures 8 — сбоев хода подряд до blocked;
 *  - maxStagnantKicks 5 — ходов без реального продвижения до blocked;
 *  - stagnantSwitchThreshold 3 — после стольких ходов без прогресса меняется подход/модель;
 *  - maxSameReplies 3 — дословных повторов ответа до эскалации модели (третий — устойчивый цикл);
 *  - maxProbesWithoutTools 3 — проверок подряд без рабочего вызова (ТЗ-5 S3);
 *  - maxProbesPerTurn 8 — жёсткий бюджет проверок окончания за ход (c21 B5).
 */
export interface GoalLimits {
  readonly maxKicks: number
  readonly maxConsecutiveFailures: number
  readonly maxStagnantKicks: number
  readonly stagnantSwitchThreshold: number
  readonly maxSameReplies: number
  readonly maxProbesWithoutTools: number
  readonly maxProbesPerTurn: number
}

/*
 * ARCH7 R8+ (в): именованные пределы объявлены здесь же литералами, а
 * goal/machine.ts и session-utils.ts их реэкспортируют. Прежде они
 * вычислялись там при загрузке модуля чтением импортированного GOAL_LIMITS —
 * ровно тот класс обращений, который при цикле импортов даёт TDZ.
 */
export const MAX_PERSIST_KICKS = 10
export const MAX_PERSIST_CONSECUTIVE_FAILURES = 8
export const MAX_PERSIST_STAGNANT_KICKS = 5
export const STAGNANT_SWITCH_THRESHOLD = 3
export const MAX_SAME_PERSIST_REPLIES = 3
export const MAX_PERSIST_PROBES_WITHOUT_TOOLS = 3
export const MAX_PERSIST_PROBES_PER_TURN = 8

export const GOAL_LIMITS: GoalLimits = Object.freeze({
  maxKicks: MAX_PERSIST_KICKS,
  maxConsecutiveFailures: MAX_PERSIST_CONSECUTIVE_FAILURES,
  maxStagnantKicks: MAX_PERSIST_STAGNANT_KICKS,
  stagnantSwitchThreshold: STAGNANT_SWITCH_THRESHOLD,
  maxSameReplies: MAX_SAME_PERSIST_REPLIES,
  maxProbesWithoutTools: MAX_PERSIST_PROBES_WITHOUT_TOOLS,
  maxProbesPerTurn: MAX_PERSIST_PROBES_PER_TURN,
})
