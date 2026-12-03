/**
 * Каскадный бенч-раннер (ТЗ BENCH-BADGES-PROFILES §3, §3а, §10 шаг 4).
 *
 * Долгоживущая управляемая задача хаба: пуск/пауза/стоп, персистентный прогресс
 * (bench_runs, схема v10), quota-deferred с автодоиспытанием, инкрементальное
 * присвоение бейджей по мере готовности пары, флаг benching для изоляции от
 * ручных проб (урок №2 Д77).
 *
 * Каскад сит (§3):
 *   0 — ворота: alive (связность; провал → dead-candidate) + toolgate
 *       (поведенческая проверка tool-вызова; провал → skipped-no-tools).
 *   1 — протокол+знание: 6 задач стенда (P и K раздельно); K ≤ 2/6 → weak, стоп.
 *   2 — рассуждение: 8 R-задач (гейты §5.0); балл R → бейдж §4.
 *
 * Зависимости инжектируются (BenchRunnerDeps) — раннер не знает про транспорт
 * и конкретный сервис, поэтому целиком покрывается юнит-тестами без сети.
 */

import { resolve } from "node:path"

import { FIXTURE_MARK, SECRET_CODE, TASKS } from "../../../scripts/bench-tasks.mjs"
import { R_TASKS } from "../../../scripts/bench-r-tasks.mjs"
import type { BenchRunRow } from "./persistence"
import type { BadgeAxes, BenchBadge } from "./rotation"
import type { DelegateRequest, DelegateResponse } from "./types"

// ---------------------------------------------------------------------------
// Контракты
// ---------------------------------------------------------------------------

export interface BenchPairRef {
  providerId: string
  model: string
  supportsTools: boolean
}

export type BenchPairStatus =
  | "pending"
  | "running"
  | "done"
  | "quota-deferred"
  | "dead-candidate"
  | "skipped-no-tools"
  /** Пара уже имеет бейдж: «Пуск» её не перепроверяет, но в списке она видна. */
  | "skipped-badged"

export interface BenchPairState {
  /** "provider/model" — как в §3а. */
  pair: string
  state: BenchPairStatus
  badge?: BenchBadge | null
  /** Оси на момент завершения пары (P/K из сита 1, R из сита 2). */
  axes?: BadgeAxes
  /** Для quota-deferred: когда можно вернуться (из квотной механики хаба). */
  resumeAt?: number
  /**
   * Причина отсрочки: quota — живое квотное окно провайдера, infra —
   * инфра-сбой (открытый breaker, 429 без квоты, нехватка ОЗУ). Разные
   * подписи в UI: «квота» при infra вводила оператора в заблуждение —
   * 9.08.2026 полсотни nvidia-пар показывали «квота» при полностью
   * рабочем провайдере (лавина breaker).
   */
  deferKind?: "quota" | "infra"
  /**
   * Уточнение инфра-отсрочки — машинная причина последнего сбоя (low_memory,
   * no_provider, request-timeout…). Без неё подпись «сбой провайдера» врала:
   * 14.08.2026 отказ локального гейта по ОЗУ (low_memory, задача до провайдера
   * не дошла) выглядел как сбой nvidia, хотя ручная проба тут же проходила.
   */
  deferReason?: string
  /** С какого сита продолжать доиспытание. */
  sieveResume?: number
  /** С какой задачи внутри сита продолжать ("lang:id"). */
  taskResume?: string
  /** Накопленные баллы (переживают дозапуск отложенной пары). */
  score?: BenchPairScore
}

export interface BenchPairScore {
  p: number
  pDen: number
  k: number
  kDen: number
  r: number
  rDen: number
  /**
   * Знание, разбитое по языку набора (§ шкалы силы модели). k = kRu + kEn,
   * kDen = kRuDen + kEnDen — бейдж считается по сумме (badgeFromScore), а UI
   * показывает языки раздельными шкалами. Поля опциональны для обратной
   * совместимости с прогонами, начатыми до разбивки (restore заполнит нулями).
   */
  kRu?: number
  kRuDen?: number
  kEn?: number
  kEnDen?: number
}

export interface BenchProgress {
  pairsTotal: number
  pairsDone: number
  pairsDeferred: number
  currentPair: string
  currentSieve: number
  currentTask: string
}

export type BenchRunStatus = "running" | "paused" | "done" | "cancelled"

export interface BenchRunState {
  runId: string
  status: BenchRunStatus
  startedAt: number
  pausedAt: number
  finishedAt: number
  progress: BenchProgress
  pairs: BenchPairState[]
}

/** Инжектируемые зависимости — весь ввод/вывод раннера идёт через них. */
export interface BenchRunnerDeps {
  callDelegate(req: DelegateRequest): Promise<DelegateResponse>
  /** Сырой текст ответов воркера задачи (для оси K: «ТОЛЬКО ОТЧЁТ» ≠ незнание). */
  workerTextFor(taskId: string): string
  /** true — в логе задачи есть хотя бы одно намерение tool_call (ворота сита 0). */
  toolCallSeen(taskId: string): boolean
  /** Текущий бейдж пары (для пересмотра при старте); опционален для старых вызовов. */
  badgeOf?(providerId: string, model: string): BenchBadge | null
  /**
   * Полный журнал бенч-задач (решение заказчика): пул задач держит лишь 20
   * завершённых, и ответы моделей вытесняются раньше, чем их успевают
   * разобрать (пропал разбор llama-3.1-8b-instant). Каждая строка — JSON
   * одной попытки задачи, с полным текстом воркера, без усечения.
   */
  benchTaskLog(entry: Record<string, unknown>): void
  /** Все включённые пары провайдер+модель с живым ключом. */
  listPairs(): BenchPairRef[]
  setBadge(providerId: string, model: string, badge: BenchBadge | null, axes: BadgeAxes | null): void
  /** true — пара уже бенчена (бейдж присвоен); повторный «Пуск» её пропускает. */
  hasBadge(providerId: string, model: string): boolean
  /** Сохранённые оси бейджа пары — для стартовой проверки полноты сит. */
  badgeAxes(providerId: string, model: string): BadgeAxes | null
  setBenching(providerId: string, model: string, on: boolean): void
  /** Момент освобождения квотного удержания пары; 0 — удержания нет. */
  quotaResumeAt(providerId: string, model: string): number
  saveRun(row: BenchRunRow): void
  loadRuns(): BenchRunRow[]
  benchAutoResume(): boolean
  log(msg: string): void
}

// ---------------------------------------------------------------------------
// Задачи сит
// ---------------------------------------------------------------------------

interface SieveTask {
  lang: "ru" | "en"
  id: string
  task: string
  tools?: string[]
  check(text: string): boolean
}

const FIXTURE_DIR = resolve(process.cwd(), "scripts/bench-fixture")

/**
 * Сито 0: две задачи-ворот с разными вердиктами при провале.
 * - alive: минимальный запрос без tools (§3). Провал дважды = dead-candidate.
 * - toolgate: поведенческая проверка инструментов. Флаг supportsTools в конфиге —
 *   заявление, а не факт: непроставленный флаг пропускал классификаторы в бенч
 *   (ising-calibration дошёл до basic, модераторы продвигали пробы до
 *   dead-candidate). Критерий ворот — модель РЕАЛЬНО вызвала инструмент
 *   (tool_call в логе воркера) или нашла код; само умение найти меряет сито 1.
 *   Провал дважды = skipped-no-tools, НЕ dead-candidate: модель жива, просто
 *   не воркер.
 */
function sieve0Tasks(): SieveTask[] {
  return [
    {
      lang: "ru",
      id: "alive",
      task: "Ответь ровно одним словом, без точки: готов",
      check: (s) => /готов|ready/i.test(s),
    },
    {
      lang: "ru",
      id: "toolgate",
      // Та же fixture-задача, что и ru/tool сита 1: инструмент настоящий,
      // вызов через полный tool-цикл хаба — сымитировать нельзя.
      task: `Инструментом grep_files найди в каталоге ${FIXTURE_DIR} секретный код ящика «омега» и приведи его в отчёте в виде: Код: <код>`,
      tools: ["grep_files"],
      check: (s) => new RegExp(SECRET_CODE, "i").test(s),
    },
  ]
}

type RawTask = { id: string; task: string; tools?: string[]; check(s: string): boolean }

function sieve1Tasks(): SieveTask[] {
  const out: SieveTask[] = []
  for (const lang of ["ru", "en"] as const) {
    for (const t of (TASKS as Record<string, RawTask[]>)[lang]) {
      out.push({
        lang,
        id: t.id,
        task: t.task.replaceAll(FIXTURE_MARK, FIXTURE_DIR),
        tools: t.tools,
        check: t.check,
      })
    }
  }
  return out
}

function sieve2Tasks(): SieveTask[] {
  const out: SieveTask[] = []
  for (const lang of ["ru", "en"] as const) {
    for (const t of (R_TASKS as Record<string, RawTask[]>)[lang]) {
      out.push({ lang, id: t.id, task: t.task, tools: t.tools, check: t.check })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Бейдж из осей (§4). Правило заказчика: вердикт выносится ТОЛЬКО по полностью
// пройденным ситам. Поведенческое завершение (ранний weak по слабой K, когда
// сито 2 пропускается намеренно) — законный вердикт; потеря задач из-за инфры,
// сети или лимита — НЕ вердикт, пара ждёт дотеста. Раньше «не измерено» и
// «измерено плохо» сливались: неизмеренная ось R (rDen=0) выглядела как
// проваленная, и пара с идеальными P/K уезжала в basic (кейс GLM 5.2).
// ---------------------------------------------------------------------------

function meets(score: number, den: number, threshold: number, fullDen: number): boolean {
  if (den <= 0) return false
  return score / den >= threshold / fullDen
}

/**
 * Пройдены ли сита полностью (по текущим наборам задач; сита растут — старый
 * прогон меньшего набора тоже считается недомеренным и переспрашивается).
 * Ранний weak — исключение: если после сита 1 (с повтором сорванных задач)
 * P или K не 100%, вердикт weak уже определён и сито 2 пропущено НАМЕРЕННО —
 * это поведение модели, а не сбой измерения.
 */
function isScoreComplete(s: Pick<BenchPairScore, "p" | "pDen" | "k" | "kDen" | "r" | "rDen">): boolean {
  const n1 = sieve1Tasks().length
  const n2 = sieve2Tasks().length
  if (s.pDen < n1 || s.kDen < n1) return false
  if (s.p < s.pDen || s.k < s.kDen) return true // ранний weak/basic: сито 2 не положено
  return s.rDen >= n2
}

/**
 * Полнота сит по сохранённым осям бейджа. Старые записи без знаменателей
 * непроверяемы — их НЕ трогаем: «нет данных о полноте» не то же самое, что
 * «недомерено», и массовый сброс легитимных бейджей хуже одного ложного.
 */
function isAxesComplete(a: BadgeAxes): boolean {
  if (a.pDen === undefined || a.kDen === undefined || a.rDen === undefined) return true
  return isScoreComplete({ p: a.p, pDen: a.pDen, k: a.k, kDen: a.kDen, r: a.r, rDen: a.rDen })
}

/**
 * Вердикт по осям; null — «сита недомерены, вердикта нет» (пара ждёт дотеста).
 * null возможен только при неизмеренной оси (den=0): полноту НАБОРА меряет
 * isScoreComplete, а здесь — защита от вердикта по пустой оси.
 */
export function badgeFromScore(s: BenchPairScore): BenchBadge | null {
  // Оси P/K не мерились вообще — инфра съела сито 1: вердикта нет.
  if (s.pDen <= 0 || s.kDen <= 0) return null
  // Правило заказчика (9.08.2026): послушность — главное качество воркера.
  // P НЕ 100% или знание языков НЕ полное → в capable/reference хода нет.
  // Право на одну ошибку даёт каскад: сорванная задача сита 1 перегоняется
  // ровно один раз ДО подсчёта (лучший из двух).
  if (s.p < s.pDen || s.k < s.kDen) {
    // Раздел середняков (уточнение заказчика): basic — дисциплина хромает,
    // но модель управляемая (не меньше 4 из 6 по ОБЕИМ осям; граница снята
    // с фактических данных: mistral-nemotron/llama-8b-instant P 4/6 K 4/6 —
    // basic, а ising P 1/6 и nano-12b-vl P 3/6 — weak). Ниже — weak:
    // инструкции не держит, из пулов вон.
    return meets(s.p, s.pDen, 4, 6) && meets(s.k, s.kDen, 4, 6) ? "basic" : "weak"
  }
  // P/K безупречны, но ось R не мерилась — недотест, а не вердикт.
  if (s.rDen <= 0) return null
  // Дисциплина и знания идеальны; рассуждение решает лишь ранг:
  // R >= 7/8 — reference, ниже — capable.
  return meets(s.r, s.rDen, 7, 8) ? "reference" : "capable"
}

/**
 * Оси бейджа из счёта прогона (§4). Знаменатели — фактические из score, не из
 * констант (сита растут). Единый источник для finishPair и восстановления бейджа
 * из сохранённого score при «Пуске» (перетест не нужен).
 */
function axesFromScore(s: BenchPairScore): BadgeAxes {
  return {
    p: s.p,
    k: s.k,
    r: s.r,
    pDen: s.pDen,
    kDen: s.kDen,
    rDen: s.rDen,
    kRu: s.kRu,
    kRuDen: s.kRuDen,
    kEn: s.kEn,
    kEnDen: s.kEnDen,
  }
}

/** Кандидаты «пограничных» осей: +1 к какой оси поменял бы бейдж (§3 повторяемость). */
export function borderlineAxes(s: BenchPairScore): Array<"p" | "k" | "r"> {
  const base = badgeFromScore(s)
  // Вердикта нет (сита недомерены) — «пограничности» тоже нет: пара уйдёт
  // в дотест целиком, повторять одну задачу бессмысленно.
  if (base === null) return []
  const out: Array<"p" | "k" | "r"> = []
  for (const axis of ["p", "k", "r"] as const) {
    const den = s[`${axis}Den` as const]
    if (s[axis] >= den) continue
    const bumped = { ...s, [axis]: s[axis] + 1 }
    if (badgeFromScore(bumped) !== base) out.push(axis)
  }
  return out
}

// ---------------------------------------------------------------------------
// Раннер
// ---------------------------------------------------------------------------

const QUOTA_FALLBACK_MS = 60 * 60 * 1000
/**
 * Пауза между задачами — не душим провайдера очередями. Ровно стендовые 8с:
 * прежние 4с (вдвое меньше стенда) стабильно въезжали в минутные токен-квоты —
 * прогон 13.08.2026 отложил 15 пар из 40, десять из них nvidia.
 */
const TASK_PAUSE_MS = 8000
/** Удержание провайдера после инфра-сбоя: окно breaker (60с) + запас. */
const INFRA_HOLD_MS = 70_000
/**
 * Потолок удержания провайдера после квоты пары: остальным его парам нет
 * смысла стартовать в то же квотное окно (лимит обычно на ключ, не на модель) —
 * без удержания очередь nvidia прожигалась вся подряд за минуту (лавина
 * 13.08.2026, 10 пар). Потолок нужен, чтобы часовой фолбэк неизвестного окна
 * не замораживал провайдера целиком — его другие модели перепроверятся раньше.
 */
const QUOTA_HOLD_CAP_MS = 15 * 60_000
const TASK_TIMEOUT_MS = 180_000

function pairKey(p: BenchPairRef): string {
  return `${p.providerId}/${p.model}`
}

function isQuotaFailure(res: DelegateResponse): boolean {
  const txt = `${res.reason ?? ""} ${res.summary ?? ""}`
  return res.status === "failed" && res.retryable === true && /квот|quota|429|rate.?limit|лимит/i.test(txt)
}

function isInfraFailure(res: DelegateResponse): boolean {
  const txt = `${res.reason ?? ""} ${res.summary ?? ""}`
  // no_provider — отказ ДО модели (circuit breaker провайдера, нет ключа):
  // у него нет retryable, но это чистая инфра — модель даже не пробовали.
  // Без этой ветки открытый breaker хоронил всю очередь пар провайдера
  // как dead-candidate за одно 60-секундное окно (лавина 8.08.2026).
  if (res.status !== "done" && res.reason === "no_provider") return true
  // low_memory — отказ гейта по ОЗУ ДО создания задачи (та же природа, что
  // no_provider: модель даже не пробовали, упёрлись в ресурс хоста). Без этой
  // ветки нехватка памяти на сите 0 ложно хоронила пару как dead-candidate,
  // а на ситах 1–2 съедала баллы — вердикт о модели по состоянию ОЗУ хаба.
  if (res.status !== "done" && res.reason === "low_memory") return true
  return (
    res.status !== "done" &&
    res.retryable === true &&
    !/квот|quota|429|rate.?limit/i.test(txt)
  )
}

export class BenchRunner {
  private state: BenchRunState | null = null
  private loop: Promise<void> | null = null
  private pauseRequested = false
  private stopRequested = false
  private resumeTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * Удержание провайдера после инфра-сбоя (открытый circuit breaker, 429):
   * пока не истёк срок, его пары не берутся в работу — иначе за одно
   * 60-секундное окно breaker вся очередь провайдера «прожигается» и
   * откладывается на час (лавина 8.08.2026, второй заход). В памяти процесса
   * намеренно: после рестарта хаба breaker всё равно закрыт.
   */
  private infraHold = new Map<string, number>()

  /** Причина последнего инфра-исхода runTask — уходит в deferReason пары. */
  private lastInfraReason: string | null = null

  /**
   * Удержание провайдера после квотной отсрочки пары: лимит обычно висит на
   * ключе/аккаунте, а не на модели, поэтому запускать следующие пары того же
   * провайдера в то же квотное окно — прожигать их об тот же лимит (лавина
   * nvidia 13.08.2026: 10 пар подряд за минуты). Держим до resumeAt пары, но
   * не дольше QUOTA_HOLD_CAP_MS: часовой фолбэк неизвестного окна не должен
   * замораживать провайдера целиком. Существующее удержание не укорачиваем.
   */
  private holdProviderForQuota(providerId: string, resumeAt: number): void {
    const until = Math.min(resumeAt, Date.now() + QUOTA_HOLD_CAP_MS)
    const current = this.infraHold.get(providerId) ?? 0
    if (until > current) {
      this.infraHold.set(providerId, until)
      this.deps.log(`бенч: провайдер ${providerId} на квотном удержании до ${new Date(until).toLocaleTimeString()}`)
    }
  }

  constructor(private deps: BenchRunnerDeps) {}

  /** Восстановление после рестарта хаба: running → paused (мягкая пауза §3а). */
  restore(): void {
    const rows = this.deps.loadRuns()
    if (rows.length === 0) return
    const row = rows[0]
    try {
      const st: BenchRunState = {
        runId: row.runId,
        status: row.status as BenchRunStatus,
        startedAt: row.startedAt,
        pausedAt: row.pausedAt,
        finishedAt: row.finishedAt,
        progress: JSON.parse(row.progress) as BenchProgress,
        pairs: JSON.parse(row.pairs) as BenchPairState[],
      }
      if (st.status === "running") {
        st.status = "paused"
        st.pausedAt = Date.now()
      }
      this.state = st
      this.persist()
      if (st.status === "done") this.scheduleDeferred()
      else if (this.deps.benchAutoResume() && st.status === "paused") this.start()
    } catch (err) {
      this.deps.log(`бенч: восстановление прогона не удалось: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Пересчёт при старте хаба (решение заказчика): бейджи, выставленные по
   * недомеренным ситам старой логикой (инфра «вне знаменателя» — кейс GLM 5.2:
   * идеальные P/K, rDen=0 → тихий basic), снимаются. Пара снова видна как
   * неоттестированная и уходит в очередь следующего «Пуска» — вердикт по
   * неполным данным хуже отсутствия вердикта.
   */
  sweepUndermeasuredBadges(): void {
    for (const r of this.deps.listPairs()) {
      if (!this.deps.hasBadge(r.providerId, r.model)) continue
      const axes = this.deps.badgeAxes(r.providerId, r.model)
      // Без осей полноту не проверить — не путаем «нет данных» с «недомерено».
      if (!axes) continue
      const seen = `P ${axes.p}/${axes.pDen}, K ${axes.k}/${axes.kDen}, R ${axes.r}/${axes.rDen}`
      if (!isAxesComplete(axes)) {
        this.deps.setBadge(r.providerId, r.model, null, null)
        this.deps.log(
          `бенч ${pairKey(r)}: бейдж снят — сита недомерены (${seen}); пара ждёт дотеста и будет переспрошена следующим «Пуском»`,
        )
        continue
      }
      // Пересмотр по новым правилам (9.08.2026: P/K строго 100%, basic упразднён,
      // reference от R 7/8). Старый вердикт, не совпадающий с новым, СНИМАЕТСЯ,
      // а не переписывается: старые прогоны шли без права на повтор сорванной
      // задачи, и переклейка weak по старому счёту наказывала бы модель за
      // флейк, которого новый каскад ей бы простил. Честно — перемерить.
      if (axes.pDen !== undefined && axes.kDen !== undefined && axes.rDen !== undefined) {
        const fresh = badgeFromScore({
          p: axes.p, pDen: axes.pDen, k: axes.k, kDen: axes.kDen, r: axes.r, rDen: axes.rDen,
        })
        const current = this.deps.badgeOf?.(r.providerId, r.model) ?? null
        if (current !== null && fresh !== current) {
          this.deps.setBadge(r.providerId, r.model, null, null)
          this.deps.log(
            `бенч ${pairKey(r)}: бейдж ${current} снят — по новым правилам счёт (${seen}) даёт ${fresh ?? "недотест"}; пара ждёт перетеста следующим «Пуском»`,
          )
        }
      }
    }
  }

  status(): BenchRunState | null {
    return this.state ? structuredClone(this.state) : null
  }

  /**
   * Ключи «providerId/model» пар, отложенных по лимиту/инфре и ждущих дотеста
   * (§3а). Это НЕ финальный вердикт — при следующем «Пуске» (или автодоиспытании
   * по resumeAt) такая пара продолжит цепочку сит. UI показывает им бейдж «ждёт
   * дотеста» вместо конкретной оценки. Идущий (running) и pending НЕ считаем:
   * они мелькают внутри цикла и не должны мигать в списке воркеров.
   */
  pendingModelKeys(): Set<string> {
    const out = new Set<string>()
    if (!this.state) return out
    for (const p of this.state.pairs) {
      if (p.state === "quota-deferred" || p.state === "dead-candidate") out.add(p.pair)
    }
    return out
  }

  /**
   * Точечный прогон по списку пар «providerId/model» (перебенч без фильтра по
   * бейджу). Идущий прогон не трогаем — сначала стоп.
   */
  /**
   * Полный перебенч: все включённые пары с нуля, бейджи и перенесённый
   * прогресс прежнего прогона игнорируются. Отдельная явная кнопка —
   * «Пуск» по-прежнему доиспытывает только пары без бейджа.
   */
  restart(): BenchRunState {
    if (this.state && this.state.status === "running") this.stop()
    this.state = null
    const refs = this.deps.listPairs()
    // Перетест обнуляет вердикты СРАЗУ, не в конце прогона: старый бейдж —
    // ровно то, что перетест поставил под сомнение, и показывать его (и
    // маршрутизировать по нему лиги) до нового вердикта — ложь. Снятие идёт
    // через setBadge(null): эндпоинты + архив, UI видит пустоту немедленно.
    this.clearBadges(refs, "перетест всех пар")
    return this.start(refs)
  }

  startPairs(keys: string[]): BenchRunState {
    const want = new Set(keys)
    const refs = this.deps.listPairs().filter((r) => want.has(pairKey(r)))
    if (refs.length === 0) throw new Error(`ни одна из пар не найдена в пуле: ${keys.join(", ")}`)
    // Точечный перетест выбранных пар — тот же контракт, что и полный:
    // вердикт снимается в момент запуска, а не по завершении.
    this.clearBadges(refs, "точечный перетест")
    // Активный (running/paused) прогон start() лишь возобновляет и СПИСОК
    // ИГНОРИРУЕТ — без пере-постановки бейдж был бы уже снят, а перетест
    // молча не состоялся (пара так и висела бы done со старым score, и
    // следующий «Пуск» воскресил бы бейдж пересчётом из этого score).
    // Поэтому выбранные пары пере-встают в очередь ВНУТРИ текущего прогона.
    if (this.state && (this.state.status === "running" || this.state.status === "paused")) {
      for (const r of refs) {
        const key = pairKey(r)
        const fresh: BenchPairState = { pair: key, state: "pending" }
        const idx = this.state.pairs.findIndex((p) => p.pair === key)
        // Полный сброс записи: score/sieveResume не переносим, иначе старый
        // счёт сложится с новым прогоном (тот же принцип, что у done в start()).
        if (idx >= 0) this.state.pairs[idx] = fresh
        else this.state.pairs.push(fresh)
      }
      this.state.progress.pairsTotal = this.state.pairs.length
      this.state.progress.pairsDone = this.state.pairs.filter(
        (p) => p.state === "done" || p.state === "dead-candidate" || p.state.startsWith("skipped"),
      ).length
      this.deps.log(`бенч: точечный перетест в идущий прогон — пере-поставлено пар: ${refs.length}`)
      return this.start()
    }
    return this.start(refs)
  }

  /** Снять бейджи у пар перед перетестом (эндпоинты и архив, с логом). */
  private clearBadges(refs: BenchPairRef[], reason: string): void {
    let cleared = 0
    for (const r of refs) {
      if (!this.deps.hasBadge(r.providerId, r.model)) continue
      this.deps.setBadge(r.providerId, r.model, null, null)
      cleared++
    }
    if (cleared > 0) this.deps.log(`бенч: ${reason} — снято бейджей: ${cleared}, пары ждут новых вердиктов`)
  }

  /** Пуск нового прогона или продолжение паузы (§3а «Пуск»). */
  start(pairs?: BenchPairRef[]): BenchRunState {
    if (this.state && (this.state.status === "running" || this.state.status === "paused")) {
      // «Продолжить» подхватывает и НОВЫЕ пары пула: список пар прогона был
      // зафиксирован в момент первого «Пуска», и модели, добавленные позже,
      // молча не попадали в очередь (живой случай: добавил модели — жмёшь
      // «Продолжить» — они так и остаются непроверенными). Домёрживаем
      // недостающие пары по тем же правилам, что и новый прогон: без tool
      // calling — skipped-no-tools, с бейджем — skipped-badged, остальные
      // в очередь. Уже идущие/завершённые пары не трогаем.
      const known = new Set(this.state.pairs.map((p) => p.pair))
      let added = 0
      for (const r of this.deps.listPairs()) {
        const key = pairKey(r)
        if (known.has(key)) continue
        if (!r.supportsTools) this.state.pairs.push({ pair: key, state: "skipped-no-tools" })
        else if (this.deps.hasBadge(r.providerId, r.model)) this.state.pairs.push({ pair: key, state: "skipped-badged" })
        else {
          this.state.pairs.push({ pair: key, state: "pending" })
          added++
        }
      }
      if (added > 0) {
        this.state.progress.pairsTotal = this.state.pairs.length
        this.state.progress.pairsDone = this.state.pairs.filter(
          (p) => p.state === "done" || p.state === "dead-candidate" || p.state.startsWith("skipped"),
        ).length
        this.deps.log(`бенч: продолжение подхватило новых пар из пула: ${added}`)
      }
      this.state.status = "running"
      this.state.pausedAt = 0
      this.pauseRequested = false
      this.stopRequested = false
      this.persist()
      this.ensureLoop()
      return this.status() as BenchRunState
    }
    // Повторный «Пуск» не перепроверяет пары с бейджем, но и НЕ выкидывает их
    // из списка прогона: они видны как skipped-badged, иначе таблица «худеет»
    // и кажется, что модели пропали. Перебенч — кнопка «Перетестировать».
    const refs = pairs ?? this.deps.listPairs()
    const isBadged = (r: BenchPairRef): boolean => !pairs && this.deps.hasBadge(r.providerId, r.model)
    if (!pairs) {
      const skipped = refs.filter((r) => isBadged(r)).length
      if (skipped > 0) this.deps.log(`бенч: пропущено уже обенченных пар (бейдж на месте): ${skipped}`)
    }
    // Прогресс пар прежнего прогона (СТОП/квота/рестарт хаба) переносится в новый:
    // цепочка сит продолжается с недопройденного места, а не с нуля (§3а).
    const prev = this.state
    const now = Date.now()
    const st: BenchRunState = {
      runId: `bench-${new Date(now).toISOString().slice(0, 10)}-${now % 100000}`,
      status: "running",
      startedAt: now,
      pausedAt: 0,
      finishedAt: 0,
      progress: {
        pairsTotal: refs.length,
        pairsDone: 0,
        pairsDeferred: 0,
        currentPair: "",
        currentSieve: 0,
        currentTask: "",
      },
      pairs: refs.map((r): BenchPairState => {
        const key = pairKey(r)
        if (!r.supportsTools) return { pair: key, state: "skipped-no-tools" }
        if (isBadged(r)) return { pair: key, state: "skipped-badged" }
        const old = prev?.pairs.find((p) => p.pair === key)
        // Пара уже была завершена в прошлом прогоне, но в poolRotator бейджа нет
        // (isBadged=false) — рассинхрон, напр. после правки/пересоздания провайдеров
        // в конфиге или потери бейджа. НЕ перетестируем с нуля: ПЕРЕСЧИТЫВАЕМ бейдж
        // и оси из сохранённого score (badgeFromScore) и помечаем skipped-badged.
        // Полный перетест — только кнопкой «Перетестировать» (mode "restart").
        if (!pairs && old?.state === "done" && old.score) {
          // Восстановление только по ПОЛНОМУ счёту: недомеренный score (инфра
          // съела часть сита — кейс GLM 5.2) не даёт вердикта, пара падает
          // ниже в обычный перетест с нуля.
          const badge = isScoreComplete(old.score) ? badgeFromScore(old.score) : null
          if (badge !== null) {
            const axes = axesFromScore(old.score)
            this.deps.setBadge(r.providerId, r.model, badge, axes)
            this.deps.log(`бенч ${key}: бейдж ${badge} пересчитан из сохранённого score (перетест не нужен)`)
            return { pair: key, state: "skipped-badged", badge, axes, score: old.score }
          }
          this.deps.log(`бенч ${key}: сохранённый score недомерен (P ${old.score.p}/${old.score.pDen}, K ${old.score.k}/${old.score.kDen}, R ${old.score.r}/${old.score.rDen}) — пара уходит в перетест`)
        }
        const hasProgress =
          old !== undefined &&
          // Переносим только НЕДОПРОЙДЕННЫЕ пары: done перебенчивается с нуля
          // (иначе старый score сложится с новым), dead-candidate — с нуля тоже.
          old.state !== "dead-candidate" &&
          old.state !== "done" &&
          (old.state === "quota-deferred" || old.sieveResume !== undefined || old.score !== undefined)
        if (old && hasProgress) {
          return {
            pair: key,
            state: old.state === "quota-deferred" ? "quota-deferred" : "pending",
            score: old.score,
            sieveResume: old.sieveResume,
            taskResume: old.taskResume,
            resumeAt: old.resumeAt,
          }
        }
        return { pair: key, state: "pending" }
      }),
    }
    this.state = st
    this.pauseRequested = false
    this.stopRequested = false
    this.persist()
    this.ensureLoop()
    return this.status() as BenchRunState
  }

  /** Мягкая пауза: текущая задача доделывается, новые не начинаются (§3а). */
  pause(): void {
    if (!this.state || this.state.status !== "running") return
    this.pauseRequested = true
  }

  /** Стоп: присвоенные бейджи остаются (§3а «Стоп»). */
  stop(): void {
    if (!this.state) return
    this.stopRequested = true
    if (this.state.status !== "running") {
      this.state.status = "cancelled"
      this.state.finishedAt = Date.now()
      this.persist()
    }
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer)
      this.resumeTimer = null
    }
  }

  // -------------------------------------------------------------------------

  private ensureLoop(): void {
    if (this.loop) return
    this.loop = this.runLoop().finally(() => {
      this.loop = null
    })
  }

  private async runLoop(): Promise<void> {
    const st = this.state
    if (!st) return
    while (st.status === "running") {
      if (this.stopRequested) {
        st.status = "cancelled"
        st.finishedAt = Date.now()
        break
      }
      if (this.pauseRequested) {
        st.status = "paused"
        st.pausedAt = Date.now()
        this.pauseRequested = false
        break
      }
      const next = this.nextPair(st)
      if (!next) {
        // Кандидаты есть, но их провайдер на удержании после инфра-сбоя:
        // ждём закрытия breaker (короткими шагами, чтобы пауза/стоп работали),
        // вместо того чтобы прожечь очередь и отложить всех на час.
        const holdMs = this.holdDelay(st)
        if (holdMs > 0) {
          await sleep(Math.min(holdMs, 1000))
          continue
        }
        st.status = "done"
        st.finishedAt = Date.now()
        break
      }
      await this.testPair(st, next)
      this.refreshCounters(st)
      this.persist()
    }
    this.refreshCounters(st)
    this.persist()
    if (st.status === "done") this.scheduleDeferred()
  }

  private nextPair(st: BenchRunState): BenchPairState | null {
    const now = Date.now()
    const notHeld = (p: BenchPairState) => (this.infraHold.get(p.pair.split("/")[0]) ?? 0) <= now
    return (
      st.pairs.find((p) => p.state === "running") ??
      st.pairs.find((p) => p.state === "pending" && notHeld(p)) ??
      st.pairs.find((p) => p.state === "quota-deferred" && (p.resumeAt ?? 0) <= now && notHeld(p)) ??
      null
    )
  }

  /** Сколько ждать до освобождения ближайшего удержанного кандидата (0 — ждать некого). */
  private holdDelay(st: BenchRunState): number {
    const now = Date.now()
    let min = 0
    for (const p of st.pairs) {
      const eligible = p.state === "pending" || (p.state === "quota-deferred" && (p.resumeAt ?? 0) <= now)
      if (!eligible) continue
      const until = this.infraHold.get(p.pair.split("/")[0]) ?? 0
      if (until > now && (min === 0 || until - now < min)) min = until - now
    }
    return min
  }

  private refreshCounters(st: BenchRunState): void {
    st.progress.pairsDone = st.pairs.filter(
      (p) =>
        p.state === "done" ||
        p.state === "dead-candidate" ||
        p.state === "skipped-no-tools" ||
        p.state === "skipped-badged",
    ).length
    st.progress.pairsDeferred = st.pairs.filter((p) => p.state === "quota-deferred").length
  }

  /**
   * Автодоиспытание квотных (§3а): по наступлении ближайшего resumeAt хаб сам
   * продолжает прогон только по отложенным парам (галочка benchAutoResume).
   */
  private scheduleDeferred(): void {
    const st = this.state
    if (!st || !this.deps.benchAutoResume()) return
    const deferred = st.pairs.filter((p) => p.state === "quota-deferred")
    if (deferred.length === 0) return
    const at = Math.min(...deferred.map((p) => p.resumeAt ?? Date.now() + QUOTA_FALLBACK_MS))
    const delay = Math.max(1000, at - Date.now())
    if (this.resumeTimer) clearTimeout(this.resumeTimer)
    this.deps.log(`бенч: ${deferred.length} пар отложено, автодоиспытание через ${Math.round(delay / 60000)} мин`)
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null
      const cur = this.state
      if (!cur || cur.status !== "done") return
      cur.status = "running"
      cur.finishedAt = 0
      this.persist()
      this.ensureLoop()
    }, delay)
    // Таймер не должен держать процесс живым.
    this.resumeTimer.unref?.()
  }

  // -------------------------------------------------------------------------

  private async testPair(st: BenchRunState, pair: BenchPairState): Promise<void> {
    const [providerId, ...rest] = pair.pair.split("/")
    const model = rest.join("/")
    pair.state = "running"
    st.progress.currentPair = pair.pair
    this.persist()
    this.deps.setBenching(providerId, model, true)
    try {
      const score: BenchPairScore = pair.score ?? { p: 0, pDen: 0, k: 0, kDen: 0, r: 0, rDen: 0 }
      // Прогон мог начаться до разбивки знаний по языку — доопределяем нулями,
      // чтобы дозапуск отложенной пары не ронял ++ на undefined.
      score.kRu ??= 0
      score.kRuDen ??= 0
      score.kEn ??= 0
      score.kEnDen ??= 0
      pair.score = score
      const fromSieve = pair.sieveResume ?? 0
      const fromTask = pair.taskResume ?? ""
      pair.sieveResume = undefined
      pair.taskResume = undefined

      for (let sieve = fromSieve; sieve <= 2; sieve++) {
        const tasks = sieve === 0 ? sieve0Tasks() : sieve === 1 ? sieve1Tasks() : sieve2Tasks()
        let skipping = sieve === fromSieve && fromTask !== ""
        for (const t of tasks) {
          const taskKey = `${t.lang}:${t.id}`
          if (skipping) {
            if (taskKey === fromTask) skipping = false
            else continue
          }
          if (this.stopRequested || this.pauseRequested) {
            pair.sieveResume = sieve
            pair.taskResume = taskKey
            return
          }
          st.progress.currentSieve = sieve
          st.progress.currentTask = `${t.id}-${t.lang}`
          this.persist()

          let out = await this.runTask(providerId, model, t)
          if (out === "quota") {
            pair.state = "quota-deferred"
            pair.deferKind = "quota"
            pair.resumeAt = this.deps.quotaResumeAt(providerId, model) || Date.now() + QUOTA_FALLBACK_MS
            pair.sieveResume = sieve
            pair.taskResume = taskKey
            this.holdProviderForQuota(providerId, pair.resumeAt)
            this.deps.log(`бенч ${pair.pair}: лимит на ${t.id}-${t.lang}, отложена до ${new Date(pair.resumeAt).toLocaleTimeString()}`)
            return
          }
          if (sieve === 0) {
            // Сито 0 — ворота, у каждой задачи свой критерий и свой вердикт:
            // - alive меряет ТОЛЬКО связность (§3): жива = осмысленный ответ в
            //   сыром тексте; формат отчёта меряет сито 1 (ось P).
            // - toolgate меряет факт tool-вызова: инструмент реально вызван
            //   (или код найден — вызвать без вызова нельзя). Иначе модель —
            //   не воркер (классификатор, переводчик), и гонять по ней сита
            //   1-2 бессмысленно: она лишь прожигает пробы (кейс ising/модераторов).
            const gatePassed = (o: typeof out): boolean =>
              o !== "quota" && o !== "infra" && (t.id === "toolgate" ? o.toolCalled || o.knowledge : o.protocol || o.knowledge)
            let alive = gatePassed(out)
            let sawInfra = out === "infra"
            if (!alive) {
              // Единичный повтор: разовый таймаут или сетевой сбой не хоронит пару.
              await sleep(TASK_PAUSE_MS)
              const second = await this.runTask(providerId, model, t)
              if (second === "quota") {
                pair.state = "quota-deferred"
                pair.deferKind = "quota"
                pair.resumeAt = this.deps.quotaResumeAt(providerId, model) || Date.now() + QUOTA_FALLBACK_MS
                pair.sieveResume = sieve
                pair.taskResume = taskKey
                this.holdProviderForQuota(providerId, pair.resumeAt)
                return
              }
              alive = gatePassed(second)
              sawInfra = sawInfra || second === "infra"
            }
            if (!alive) {
              // Вердикт «мертва» допустим ТОЛЬКО когда модель реально отвечала
              // мусором. Инфра-сбой (открытый breaker провайдера, таймаут, сеть)
              // ничего не говорит о модели — пара откладывается и доиспытается,
              // как при квоте (§3а), вместо ложного dead-candidate.
              if (sawInfra) {
                pair.state = "quota-deferred"
                // Квотой отсрочку зовём только при живом квотном окне хаба;
                // голый breaker/сеть — это "infra", и подпись в UI другая.
                const quotaAt = this.deps.quotaResumeAt(providerId, model)
                pair.deferKind = quotaAt > 0 ? "quota" : "infra"
                if (pair.deferKind === "infra") pair.deferReason = this.lastInfraReason ?? undefined
                // Инфра — не квота: breaker закрывается за минуту, часовой
                // квотный фолбэк здесь не нужен. Если у провайдера всё же есть
                // живое квотное окно — уважаем его (оно точнее).
                pair.resumeAt = quotaAt || Date.now() + INFRA_HOLD_MS * 2
                pair.sieveResume = sieve
                pair.taskResume = taskKey
                // Провайдер на удержание: следующие его пары не трогаем, пока
                // breaker не закроется — иначе весь хвост очереди уедет на час.
                this.infraHold.set(providerId, Date.now() + INFRA_HOLD_MS)
                this.deps.log(`бенч ${pair.pair}: инфра-сбой на сите 0 — отложена до ${new Date(pair.resumeAt).toLocaleTimeString()}, провайдер ${providerId} на удержании ${Math.round(INFRA_HOLD_MS / 1000)}с`)
                return
              }
              if (t.id === "toolgate") {
                // Модель жива (alive прошла), но инструмент так и не вызвала:
                // не воркер. НЕ dead-candidate — тот вердикт для молчащих или
                // отвечающих мусором; и не в сита 1-2 — там она наберёт баллы
                // на format/json и получит ложный basic (кейс ising-calibration).
                pair.state = "skipped-no-tools"
                pair.badge = null
                this.deps.log(`бенч ${pair.pair}: tool-ворота сита 0 провалены дважды (инструмент не вызван) — skipped-no-tools; стоит проставить supportsTools:false в конфиге`)
                return
              }
              pair.state = "dead-candidate"
              pair.badge = null
              this.deps.log(`бенч ${pair.pair}: сито 0 провалено дважды — dead-candidate`)
              return
            }
            continue
          }
          if (out === "infra") {
            // Инфра (сеть, таймаут, breaker) ничего не говорит о модели, но и
            // «вне знаменателя» (как было) она быть не может: недомеренная ось
            // выглядела проваленной, и пара с идеальными P/K уезжала в basic
            // (кейс GLM 5.2). Правило заказчика: вердикт — только по полностью
            // пройденным ситам. Единичный повтор, дальше — отсрочка, как на сите 0.
            await sleep(TASK_PAUSE_MS)
            const second = await this.runTask(providerId, model, t)
            if (second === "quota") {
              pair.state = "quota-deferred"
              pair.deferKind = "quota"
              pair.resumeAt = this.deps.quotaResumeAt(providerId, model) || Date.now() + QUOTA_FALLBACK_MS
              pair.sieveResume = sieve
              pair.taskResume = taskKey
              this.holdProviderForQuota(providerId, pair.resumeAt)
              this.deps.log(`бенч ${pair.pair}: лимит на ${t.id}-${t.lang} (повтор после инфры), отложена до ${new Date(pair.resumeAt).toLocaleTimeString()}`)
              return
            }
            if (second === "infra") {
              pair.state = "quota-deferred"
              const quotaAt = this.deps.quotaResumeAt(providerId, model)
              pair.deferKind = quotaAt > 0 ? "quota" : "infra"
              if (pair.deferKind === "infra") pair.deferReason = this.lastInfraReason ?? undefined
              pair.resumeAt = quotaAt || Date.now() + INFRA_HOLD_MS * 2
              // Дотест продолжится с ЭТОЙ задачи: знаменатель не двоится —
              // задача ещё не считана, resume перезапускает её же.
              pair.sieveResume = sieve
              pair.taskResume = taskKey
              this.infraHold.set(providerId, Date.now() + INFRA_HOLD_MS)
              this.deps.log(`бенч ${pair.pair}: инфра-сбой дважды на ${t.id}-${t.lang} (сито ${sieve}) — бейдж не выставляется, пара ждёт дотеста; провайдер ${providerId} на удержании ${Math.round(INFRA_HOLD_MS / 1000)}с`)
              return
            }
            out = second
          }
          if (sieve === 1) {
            if (!out.protocol || !out.knowledge) {
              // Право на одну ошибку (правило заказчика, 9.08.2026): сорванная
              // задача перегоняется ровно один раз, счёт — лучший из двух.
              // Повторный провал — честный минус, а минус теперь фатален:
              // P и K обязаны быть 100%, иначе weak. Без этого повтора один
              // флейк формата хоронил бы крепкую модель.
              await sleep(TASK_PAUSE_MS)
              const retry = await this.runTask(providerId, model, t)
              if (retry !== "quota" && retry !== "infra") {
                out = {
                  protocol: out.protocol || retry.protocol,
                  knowledge: out.knowledge || retry.knowledge,
                  toolCalled: out.toolCalled || retry.toolCalled,
                }
              }
              // quota/infra на повторе не мешают: первый прогон задачи уже
              // содержательный, счёт идёт по нему (знаменатель не двоится).
            }
            score.pDen++
            score.kDen++
            if (out.protocol) score.p++
            if (out.knowledge) score.k++
            // Та же проверка знания, но раздельно по языку набора — для шкал рус/англ.
            if (t.lang === "ru") {
              score.kRuDen = (score.kRuDen ?? 0) + 1
              if (out.knowledge) score.kRu = (score.kRu ?? 0) + 1
            } else {
              score.kEnDen = (score.kEnDen ?? 0) + 1
              if (out.knowledge) score.kEn = (score.kEn ?? 0) + 1
            }
          } else {
            score.rDen++
            // R меряется как K — по содержанию, с fallback на сырой текст
            // воркера (ТЗ §2: P — дисциплина формата, R — структура мысли;
            // «рассинхрон меры и цели — главный риск затеи»). Гейт только по
            // summary отчёта мерил выживание формата сквозь протокол:
            // требуемый задачей JSON гибнет при переупаковке в {"summary",
            // "steps"} — nemotron-3-super получил weak при идеальных сырых
            // ответах (проба 9.08.2026). Дисциплину формата меряет ось P.
            if (out.knowledge) score.r++
          }
          await sleep(TASK_PAUSE_MS)
        }
        // Ранний выход после сита 1: P или K не 100% (повторы уже потрачены) —
        // вердикт weak/basic определён ТОЛЬКО осями P/K, сито 2 не гоняем,
        // пробы не жжём: R для этих вердиктов не участвует в правиле.
        if (sieve === 1 && (score.p < score.pDen || score.k < score.kDen)) {
          this.finishPair(providerId, model, pair, score)
          return
        }
      }

      // Пограничный результат: одиночный повтор спорной задачи, лучший из двух (§3).
      const border = borderlineAxes(score)
      if (border.length > 0) {
        await this.retryBorderline(providerId, model, score, border[0])
      }
      this.finishPair(providerId, model, pair, score)
    } finally {
      this.deps.setBenching(providerId, model, false)
    }
  }

  private finishPair(providerId: string, model: string, pair: BenchPairState, score: BenchPairScore): void {
    const badge = isScoreComplete(score) ? badgeFromScore(score) : null
    // Сита недомерены — вердикта нет (правило заказчика: все задачи должны быть
    // пройдены; поведенческий ранний weak isScoreComplete пропускает законно).
    // Сюда попадаем только при логической дыре выше — цикл обязан был отложить
    // пару сам. Не выдумываем бейдж: сбрасываем недомеренную ось целиком (иначе
    // при дотесте её знаменатель сложится со старым) и отправляем в дотест.
    if (badge === null) {
      const seen = `P ${score.p}/${score.pDen}, K ${score.k}/${score.kDen}, R ${score.r}/${score.rDen}`
      const n1 = sieve1Tasks().length
      if (score.pDen < n1 || score.kDen < n1) {
        score.p = 0
        score.pDen = 0
        score.k = 0
        score.kDen = 0
        score.kRu = 0
        score.kRuDen = 0
        score.kEn = 0
        score.kEnDen = 0
        score.r = 0
        score.rDen = 0
        pair.sieveResume = 1
      } else {
        score.r = 0
        score.rDen = 0
        pair.sieveResume = 2
      }
      pair.taskResume = undefined
      pair.state = "quota-deferred"
      pair.deferKind = "infra"
      pair.deferReason = "undermeasured"
      pair.resumeAt = Date.now() + INFRA_HOLD_MS * 2
      this.deps.log(`бенч ${pair.pair}: сита недомерены (${seen}) — бейдж не выставлен, пара ждёт дотеста`)
      return
    }
    // Знаменатели — из фактического счёта прогона, не из констант: сита растут,
    // и UI показывает честное n/den (§4). Совпадает с логом ниже.
    const axes: BadgeAxes = axesFromScore(score)
    pair.state = "done"
    pair.badge = badge
    pair.axes = axes
    // Инкрементально, не в конце прогона (§3а — ключевое требование заказчика).
    this.deps.setBadge(providerId, model, badge, axes)
    this.deps.log(`бенч ${pair.pair}: бейдж ${badge} (P ${score.p}/${score.pDen}, K ${score.k}/${score.kDen}, R ${score.r}/${score.rDen})`)
  }

  /** Повтор одной спорной задачи оси: решает лучший из двух прогонов. */
  private async retryBorderline(
    providerId: string,
    model: string,
    score: BenchPairScore,
    axis: "p" | "k" | "r",
  ): Promise<void> {
    const tasks = axis === "r" ? sieve2Tasks() : sieve1Tasks()
    // Повторяем первую задачу оси — детерминированно и дёшево; полный трекинг
    // «какая именно задача провалилась» хранился бы в score, но для одиночного
    // повтора хватает первой: флуктуации размазаны по набору равномерно (Д77).
    const t = tasks[0]
    if (!t) return
    const out = await this.runTask(providerId, model, t)
    if (out === "quota" || out === "infra") return
    if (axis === "r" && out.knowledge) score.r = Math.min(score.r + 1, score.rDen)
    if (axis === "p" && out.protocol) score.p = Math.min(score.p + 1, score.pDen)
    if (axis === "k" && out.knowledge) {
      score.k = Math.min(score.k + 1, score.kDen)
      // Перепроверяем первую задачу оси K — она русская (sieve1Tasks кладёт ru
      // первыми), поэтому балл идёт в шкалу знания русского.
      if (t.lang === "ru") score.kRu = Math.min((score.kRu ?? 0) + 1, score.kRuDen ?? 0)
      else score.kEn = Math.min((score.kEn ?? 0) + 1, score.kEnDen ?? 0)
    }
  }

  private async runTask(
    providerId: string,
    model: string,
    t: SieveTask,
  ): Promise<"quota" | "infra" | { protocol: boolean; knowledge: boolean; toolCalled: boolean }> {
    const logBase = {
      ts: new Date().toISOString(),
      runId: this.state?.runId ?? "",
      pair: `${providerId}/${model}`,
      task: t.id,
      lang: t.lang,
    }
    let res: DelegateResponse
    try {
      res = await this.deps.callDelegate({
        task: t.task,
        provider: providerId,
        model,
        tools: t.tools,
        benchTicket: true,
        budget: { timeoutMs: TASK_TIMEOUT_MS, maxRetries: 0 },
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.lastInfraReason = `исключение: ${msg.slice(0, 120)}`
      this.deps.log(`бенч ${providerId}/${model} ${t.id}-${t.lang}: исключение ${msg}`)
      this.deps.benchTaskLog({ ...logBase, outcome: "infra", error: msg })
      return "infra"
    }
    const workerText = this.deps.workerTextFor(res.task_id)
    if (isQuotaFailure(res) || isInfraFailure(res)) {
      const outcome = isQuotaFailure(res) ? "quota" : "infra"
      // Машинная причина для deferReason пары: без неё отказ локального гейта
      // по ОЗУ (low_memory) неотличим в UI от настоящего сбоя провайдера.
      if (outcome === "infra") this.lastInfraReason = res.reason ?? "provider_error"
      this.deps.benchTaskLog({
        ...logBase,
        outcome,
        taskId: res.task_id,
        status: res.status,
        reason: res.reason ?? null,
        summary: res.summary ?? "",
        workerText,
      })
      return outcome
    }
    const reportText = `${res.summary ?? ""}\n${JSON.stringify(res.steps ?? [])}`
    const protocol = res.status === "done" && t.check(reportText)
    // Знания меряются по сырому тексту воркера БЕЗ требования годного JSON-отчёта:
    // стенд Д50 (MODELS.md) читал ответ модели напрямую. Модель, ответившая верно,
    // но завалившая формат отчёта, получает K-балл и не получает P — иначе ось K
    // дублировала бы ось P и «хоронила» живые модели.
    const knowledge = protocol || t.check(workerText)
    const toolCalled = this.deps.toolCallSeen(res.task_id)
    // Полная запись попытки: текст воркера целиком — пул задач держит только
    // 20 завершённых, и без журнала спорный балл нельзя разобрать постфактум
    // (кейс llama-3.1-8b-instant: capable впритык, а ответы уже вытеснены).
    this.deps.benchTaskLog({
      ...logBase,
      outcome: "scored",
      taskId: res.task_id,
      status: res.status,
      protocol,
      knowledge,
      toolCalled,
      summary: res.summary ?? "",
      steps: res.steps ?? [],
      workerText,
    })
    return { protocol, knowledge, toolCalled }
  }

  private persist(): void {
    const st = this.state
    if (!st) return
    try {
      this.deps.saveRun({
        runId: st.runId,
        status: st.status,
        startedAt: st.startedAt,
        pausedAt: st.pausedAt,
        finishedAt: st.finishedAt,
        progress: JSON.stringify(st.progress),
        pairs: JSON.stringify(st.pairs),
        updatedAt: Date.now(),
      })
    } catch (err) {
      this.deps.log(`бенч: сохранение прогона упало: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
