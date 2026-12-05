import type { TurnUsageMeter } from "./turn-usage"
import type { ContextBudget } from "./context-budget"
import type { ContextPolicy } from "./context-policy"
import type { RequestMetrics } from "./request-metrics"
import type { EconomyBudget } from "./token-economy"
import type { EconomySummary } from "./token-economy-store"
import type { RequestReview } from "./request-preview"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"
import type { WorkerLLMClient, CompleteOptions } from "@/lib/mcp-hub/delegate/llm-client"
import type { ChatMessage, ToolDef } from "@/lib/mcp-hub/protocol"
import type { AgentTask, AgentChat } from "./types"

/* ARCH5 §3.5: контракты оркестратора хода (EndpointLease, AgentDeps,
 * AgentEvent, ActiveRun) вынесены из session-utils.ts (бюджет ≤ 600 строк).
 * session-utils.ts реэкспортирует их — внешние импорты не меняются. */

export interface EndpointLease {
  client: WorkerLLMClient
  providerId: string
  model: string
  keyId: string
  contextTokens: number
  maxOutputTokens: number
  /**
   * Таймаут запроса этого эндпоинта, мс — дедлайн, по которому complete()
   * упадёт и ход переключится на следующую модель пула. Идёт в событие
   * llm-wait для обратного отсчёта в UI.
   */
  requestTimeoutMs: number
  /**
   * Vision-способность арендованной модели. Отсутствие поля = «неизвестно» и
   * трактуется как отсутствие зрения: безопаснее делегировать распознавание,
   * чем скормить картинку слепой модели.
   */
  vision?: "none" | "weak" | "full"
  noteStart: () => void
  success: (sample: { latencyMs: number; genMs?: number | null; ttftMs?: number | null; outputTokens?: number }) => void
  failure: (err: unknown) => void
}

export interface AgentDeps {
  summaryWindow?: () => number
  previewModel?: (role: "worker" | "router", forcedModel?: string | null) => {client: WorkerLLMClient; contextTokens: number; maxOutputTokens: number; requestTimeoutMs?: number} | null
  host: DelegateHost
  /** Все инструменты хаба с префиксованными именами (getExposedTools менеджера).
   *  ТЗ-3 (B10): servers — фильтр серверов проекта (toolServers), применяется
   *  и к гибридной выдаче (счётчики buildMetaTools), чтобы search_tools не
   * рекламировал скрытые инструменты отключённых в проекте серверов. */
  /** compactSchemas — поле политики policy.context.compactToolSchemas. */
  listTools: (compactSchemas?: boolean, servers?: string[]) => ToolDef[]
  /** ТЗ V39-03: полный набор ПОДКЛЮЧЁННЫХ инструментов (состояние исполнения,
   *  без lazy-выдачи схем) — для доступности браузера в решении по цели.
   *  Опционально: без него используется listTools(false, servers). */
  executionTools?: (servers?: string[]) => ToolDef[]
  /** Манипуляционная проверка X2/X18 (method-activation): отсрочка схем в наборе хода. Опционально для двойников. */
  toolDeferrals?: (servers?: string[]) => { thresholdDeferred: boolean; thirdPartyTokens: number; codeIndexDeferred: number }
  /**
   * Правка 1 ревью tz13-c3 (lazy-tools): компактный каталог инструментов
   * «сервер → имена» для системного промпта, когда у агента включена ленивая
   * выдача схем. Аргумент — фильтр серверов проекта (toolServers); пустой
   * список/undefined = без фильтра. null — каталог не нужен (все схемы
   * отдаются целиком). Опционально для тестовых двойников.
   */
  toolCatalog?: (servers?: string[]) => string | null
  /**
   * Аренда эндпоинта по роли. Роль `vision` — пул VISION («глаза»): сервис
   * возвращает null, если пул выключен или пуст, и вызывающий откатывается
   * на vision-модели пула режима (requireVision).
   *
   * opts.exclude — пара «providerId/model», только что упавшая в этом ходе:
   * без исключения скоринг ротации выбирал её же снова (одиночный сбой не
   * открывает breaker), и ход бился об одну модель подряд, не спрашивая
   * остальной пул (живой случай: «эндпоинт сменён» дважды на ту же модель).
   */
  acquire: (
    role: "worker" | "router" | "vision" | "summary",
    neededPromptTokens: number,
    forcedModel?: string | null,
    opts?: { requireVision?: boolean; requireTools?: boolean; exclude?: string | string[]; excludePairs?: string[]; excludeProviders?: string[]; maxOutputTokens?: number },
  ) => EndpointLease | null
  /**
   * Vision-способность запинённой модели: null — пина нет или модели нет в пуле.
   * Опционально: тестовым двойникам, которые не проверяют vision, не нужно
   * реализовывать метод (как recordLowMemoryRefusal в DelegateService).
   */
  modelVision?: (role: "worker" | "router", forcedModel?: string | null) => "none" | "weak" | "full" | null
  /**
   * Выучить «пара provider+model не умеет tool calling» (400 tools-unsupported).
   * Пишется в конфиг провайдеров, чтобы ротация агента И воркеров больше не
   * выдавала эту пару. Опционально: тестовые двойники могут не реализовывать.
   */
  markToolsUnsupported?: (providerId: string, model: string) => void
  /**
   * Диагностика «почему acquire вернул null»: сколько кандидатов в пуле, сколько
   * из них умеют tool calling и когда освободится ближайший пригодный. Различает
   * «tool-моделей нет вовсе» (менять состав пула) от «есть, но в кулдаунах»
   * (подождать) — без неё оба случая выглядели одинаковым null, и ошибка хода
   * врала про отсутствие моделей при полном пуле. Опционально для двойников.
   */
  explainAcquire?: (
    role: "worker" | "router" | "vision" | "summary",
    neededPromptTokens: number,
    forcedModel?: string | null,
    opts?: { requireVision?: boolean; requireTools?: boolean },
  ) => { total: number; toolCapable: number; earliestReadyAt: number | null }
  /**
   * Есть ли хоть один включённый пул. Нужен, чтобы отличить «пулы выключены
   * оператором» от «эндпоинты кончились» — иначе на выключенный тумблер агент
   * отвечал бы про лимиты и ключи, и причину пришлось бы искать наугад.
   * Опционально: тестовым двойникам реализовывать не обязательно.
   */
  poolsEnabled?: () => boolean
  /**
   * Человеческое объяснение «пул РЕЖИМА агента выключен» (или null, если
   * включён). Режим жёстко привязан к своему пулу — отката на соседний нет:
   * ROUTER при выключенном пуле ROUTER должен сразу дать ошибку с этим
   * текстом, а не тихо работать на воркерах (наблюдалось вживую: ход выглядел
   * зависшим на чужом пуле). Опционально для тестовых двойников.
   */
  poolDisabledMessage?: (role: "worker" | "router") => string | null
  /**
   * Вызов целиком в границах настроек хаба (разрешённые директории и сайты)
   * И его аргументы реально проверяются guard'ами. Для таких вызовов
   * Подтверждение в чате не показывается: хаб всё равно жёстко заблокирует
   * нарушение на исполнении, карточка лишь дублировала бы защиту.
   * Инструменты «исполнение кода» сюда не попадают — их аргументы guard'ы
   * не разбирают (команда сама решает, куда писать).
   * Опционально: тестовые двойники без него сохраняют прежнее поведение.
   */
  withinBoundaries?: (toolName: string, args: unknown, description?: string) => boolean
  /**
   * Предел итераций цикла за ход из настроек хаба (плитка «Настройки»).
   * Проектный settings.maxIterations сильнее. Опционально: тестовые двойники
   * без него получают движковый дефолт DEFAULT_AGENT_MAX_ITERATIONS.
   */
  hubMaxIterations?: () => number | null
  /**
   * c14 (аудит c13, V4-1 «адаптивный файрвол делегирования»): сводка экономики
   * пула воркеров — сколько пригодных эндпоинтов и цена входа самого дешёвого
   * ($/1M; 0 — бесплатные). По отношению ρ = цена(роутер)/цена(воркер) движок
   * сжимает или расширяет бюджет ПРЯМЫХ чтений оркестратора ROUTER: платить
   * дорогой модели за чтения бессмысленно, когда дешёвый воркер рядом; и
   * наоборот — некому делегировать, так пусть сильная модель читает сама.
   * null/отсутствие метода (тестовые двойники) — дефолт 12k/8 без адаптации.
   */
  workerEconomics?: () => { usable: number; cheapestInputPer1M: number } | null
}

export type AgentEvent = (
  | { type: "turn-start"; chatId: string; at: number
      /** ТЗ V39-07: новый ход пользователя / автопродолжение / повтор после transient-сбоя. */
      kind?: "user" | "auto-continue" | "transient-retry"
      claimId?: string }
  | { type: "assistant-text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool-start"; callId: string; name: string; args: string }
  | {
      type: "tool-end"
      callId: string
      name: string
      ok: boolean
      result: string
      durationMs: number
      fileDiff?: string
      /** Изображения из результата (скриншоты) — чат показывает их сразу. */
      images?: Array<{ mimeType: string; data: string; url?: string }>
      /** Путь зрения: сама/делегировано/потеряно (см. ToolCallRecord). */
      visionPath?: "self" | "delegated" | "dropped"
      visionModel?: string
    }
  | { type: "confirm-request"; callId: string; toolName: string; args: string; diffPreview?: string }
  | { type: "question-request"; callId: string; question: string; options: string[] }
  | { type: "note"; text: string }
  /**
   * ARCH7 (2026-12-05): методика РЕАЛЬНО сработала (не «флаг доставлен»).
   * Испускается в момент срабатывания; стенд копит в metrics.methodActivations
   * и помечает прогон руки B с нулём активаций недействительным
   * (agent/core/method-activations.ts, scripts/arch7-live-ab.mjs).
   */
  | { type: "method-activation"; method: string; detail?: string }
  | { type: "endpoint"; providerId: string; model: string }
  /**
   * S21, Д3 (ТЗ §2.3): usage одного запроса к провайдеру. Испускается ОДНОЙ
   * точкой ядра там, где нормализованный usage уже известен (turn-usage /
   * usage-normalizer), — на каждый физический запрос к LLM. До s21 стенд
   * X8 слушал step_finish, который хаб не испускает вообще, поэтому
   * continuationCacheHitRate всегда был null во всех 608 прогонах s20.
   * kind разделяет запросы по смыслу для метрики ttl-continuation:
   *  - "first" — первый запрос хода;
   *  - "tool-round" — раунд «модель → инструмент → модель» (паузу
   *    автопродолжения методика не затрагивает — в знаменатель X8 не входит);
   *  - "auto-continuation" — автопродолжение после паузы TTL (turn-commit);
   *  - "auxiliary" — служебные запросы (сводки, делегирование), не ход.
   * Д8: providerId/model — ФАКТИЧЕСКИЙ обслуживавший эндпоинт (после
   * ротации), чтобы стенд считал кэш-коэффициенты настоящего провайдера,
   * а не заявленного в конфиге (дефект s20: коэффициенты google при
   * фактически обслуживавшем nvidia). Д22: reasoningEffort — фактически
   * отправленное усилие; effortSupported — принимает ли его модель.
   */
  /**
   * ARCH7 реплей: точный ответ модели на ОДИН основной запрос хода — то, что
   * реплей подаёт как сценарий, без восстановления по llm-wait/preview/tool-*.
   * Испускается только при MCP_HUB_TRACE_MODEL_CALLS=1 (стенд), сразу после
   * request-usage того же запроса. requestHash — sha256 отправленных
   * сообщений и схем инструментов (диагностика расхождений).
   */
  | {
      type: "model-call"
      kind: "first" | "tool-round" | "auto-continuation"
      text: string
      toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
      requestHash: string
      messages: number
    }
  | {
      type: "request-usage"
      providerId: string
      model: string
      input: number
      cacheRead: number
      cacheWrite: number
      kind: "first" | "tool-round" | "auto-continuation" | "auxiliary"
      reasoningEffort?: string | number | null
      effortSupported?: boolean | null
    }
  /**
   * S21, Д16 (ТЗ §2.16): манипуляционная проверка доставки руки A/B. Хаб
   * испускает эффективную конфигурацию хода в его начале: стенд сверяет
   * её с конфигом руки, а совпадение конфигов A и B — отказ до старта
   * («руки не различаются»). В s20 переключатель MCP_HUB_EXPERIMENT
   * задавался в окружении КЛИЕНТА, а читался процессом ХАБА — руки не
   * различались и 11 экспериментов были A/A-прогонами.
   */
  | {
      type: "effective-config"
      experiments: string[]
      /** S21, Д16-бис: ВСЕ методики хода (флаги + глобальные каталога/инструментов) с учётом переопределения проекта. */
      experimentsAll?: string[]
      /** Контекст хода из политики (R16: тип оси импортирован из core/policy). */
      contextMode: import("./core/policy/mode").ContextMode | null
      /**
       * S21, Д3-бис: ось completion хода (persist ⇔ автопродолжения есть).
       * Без persistMode у чата метрика X8 (continuationCacheHitRate по
       * kind="auto-continuation") не измеряется — стенд сверяет ось
       * так же, как контекст (X12), и валит прогон как config-invalid.
       */
      continueAcrossTurns: boolean
      reasoningEffort: string | number | null
      maxIterations: number | null
      hooks: string[]
      /** X18: инструменты кодового индекса, доступные ходу (индекс включён и имя не запрещено проектом). */
      codeIndexTools?: string[]
    }
  /**
   * LLM-запрос в полёте: deadlineAt — момент (epoch мс), когда истечёт таймаут
   * и ход переключится на другой эндпоинт пула. null — запрос завершён,
   * обратный отсчёт в UI гаснет.
   */
  | {
      type: "llm-wait"
      deadlineAt: number | null
      /**
       * Кто именно ждёт ответа, если это НЕ рабочая модель хода (например,
       * vision-делегация): UI показывает эту подпись вместо endpoint, чтобы
       * отсчёт не приписывался чужой модели. Отсутствует — ждёт рабочая.
       */
      model?: string
      /**
       * «wait» — запроса в полёте НЕТ: ход пережидает квоту/кулдаун пула до
       * deadlineAt. Без фазы UI на время таких пауз терял модель и таймер
       * (живой случай: 120-секундное ожидание 429 выглядело как зависание),
       * а подпись «думает» была бы ложью. Отсутствует — обычный LLM-запрос.
       *
       * «process» — ответ получен, идёт обработка результатов/инструментов до
       * следующего запроса. deadlineAt — сторожевой срок фазы (requestTimeoutMs
       * текущего эндпоинта): UI ведёт ОБРАТНЫЙ отсчёт, а не секундомер вверх —
       * по требованию: «уже 7:44» не отвечает на вопрос «сколько ещё ждать»
       * и выглядит как зависание (живой случай 13.08.2026).
       */
      phase?: "wait" | "process"
    }
  | { type: "tasks"; tasks: AgentTask[] }
  | { type: "done"; status: "idle" | "awaiting-confirm"; stopped?: boolean
      /** ТЗ-АРХ-4-АУДИТ (P1-06): ход завершился, но НЕ сохранился на диск —
       * статус idle здесь только про реестр ходов, НЕ про сохранение.
       * UI/клиент обязаны видеть, что durable-коммита не было. */
      persistence?: "failed"
      /** ТЗ V39-07: исход хода отдельно от факта сохранения. */
      turnOutcome?: "completed" | "error" | "stopped"
      /** "committed" — только после подтверждённой записи на диск. */
      commitStatus?: "committed" | "failed"
      commitError?: string
      /** ТЗ V39-01: статус цели (тот же, что записан на диск). */
      goalStatus?: import("./core/goal-decision").GoalStatus }
  /** ТЗ V39-01: решение по цели — одно на сессию, диск и UI. */
  | { type: "goal"; goalId: string; kind: import("./core/goal-spec").GoalKind; status: import("./core/goal-decision").GoalStatus; reasons: string[]; report: string }
  | { type: "error"; message: string }
  | { type: "assistant-preview"; text: string }
  | { type: "snapshot"; events: AgentEvent[] }

) & { runId?: string; eventId?: number }

export type Sink = (ev: AgentEvent) => void

export interface PendingConfirm {
  callId: string
  resolve: (answer: { approved: boolean; alwaysAllow?: boolean }) => void
}

export interface PendingQuestion {
  callId: string
  resolve: (answer: string) => void
}

export interface ActiveRun {
  /** ТЗ V39-07: вид запуска и ключ идемпотентного claim. */
  turnKind?: "user" | "auto-continue" | "transient-retry"
  claimId?: string
  /** ARCH5 §3.2.1: замороженный конфиг хода — строится РОВНО один раз (INIT). */
  config?: import("./core/turn-config").TurnConfig
  /** ARCH5 §3.2.1: живой тумблер «Добиваться окончания» — меняется ТОЛЬКО
   *  типизированным событием TurnInputEvent (без перечитывания диска). */
  liveContinuation?: boolean
  /** ТЗ V39-06: журнал расходов цели (общий для main/aux/child всех ходов цели). */
  ledger?: import("./core/usage-ledger").UsageLedger
  /** ТЗ V39-01: вычисление решения по цели по фактам окна (ставит цикл хода). */
  goalEvaluator?: (substantiveReply: string, turnRecords: readonly import("./types").ToolCallRecord[]) => import("./core/goal-decision").GoalDecision
  contextBudgets?: Map<string,ContextBudget>
  liveContext?: {policy:ReturnType<typeof ContextPolicy>;estimatedInput:number;estimateSource:string;ephemeralState:string;providerName:string}
  requestMetrics?: RequestMetrics
  usageMeter: TurnUsageMeter
  economySummaries?: EconomySummary[]
  economyRawMessages?: ChatMessage[]
  economyBudget?: EconomyBudget
  lastOutgoing?: ChatMessage[]
  workingSetPaths?: Set<string>
  workingSetIteration?: number
  lastReasoningEffort?: CompleteOptions['reasoningEffort']
  economyFrozen?: { prefix:ChatMessage[]; userId:string }
  captureProtocol?: () => ChatMessage[] | undefined
  economyAbort?: AbortController
  economyReviewedHash?: string
  waitingReview?: {view: RequestReview; messages: ChatMessage[]; tools: ToolDef[]; client: WorkerLLMClient; reasoningEffort?: string | number; resolve: (value: {messages: ChatMessage[]; tools: ToolDef[]; maxOutputTokens: number} | null) => void}
  reviewPausedMs?: number
  reviewRevision?: string
  nextRequestReason?: string
  prepared?: { messages: ChatMessage[]; tools: ToolDef[]; revision?: string; maxOutputTokens?: number; reviewEachStep?: boolean }
  chatId: string
  abort: AbortController
  events: AgentEvent[]
  runId: string
  sequence: number
  controls: Map<string, AgentEvent>
  previewText: string
  eventBytes?: number
  eventSizes?: number[]
  replayTruncated?: boolean
  sinks: Set<Sink>
  /**
   * Ход запущен авто-пинком «Добиваться окончания»: сам пинок уже является
   * проверкой завершённости, поэтому «yes» первым же ответом — честный конец
   * (persistProbes стартует с 1, а не 0).
   */
  persistKicked?: boolean
  /**
   * c16 (аудит c15, P0-1/P1-5): режим плана хода — нужен в catch старта:
   * ошибка LLM в ходе-плане обязана дойти до finishRun С planTurn, иначе
   * продолжение не создаётся и работа молча бросается на полпути.
   */
  planTurn?: boolean
  /**
   * c16 (аудит c15, P0-1): ход — ретрай после transient-сбоя (429/сеть).
 * PERSIST_KICK в историю НЕ дописывался: модель получает эфемерное
   * указание продолжить с места остановки (см. loop, блок recovery-уведомления).
   */
  resumeAfterError?: boolean
  waiting: PendingConfirm | null
  /** Ожидание ответа пользователя на ask_user (ход приостановлен). */
  waitingQuestion: PendingQuestion | null
  /** Момент старта хода — для turnDurationMs в финальном сообщении. */
  startedAt: number
  /**
   * Финал уже записан (finishRun выполнился). Защищает от двойного финала:
   * stopTurn финализирует ход мгновенно, а позже цикл, отвиснув,
   * попытается завершить его повторно.
   */
  finished?: boolean
  /**
   * Текст ответа, накопленный из assistant-text событий текущего хода.
   * Нужен stopTurn: он финализирует ход немедленно, не дожидаясь цикла,
   * и обязан сохранить частичный ответ — сам цикл держит текст в локальных
   * переменных, снаружи недоступных.
   */
  partialText: string
  /**
   * Живой объект чата, который держит и мутирует цикл хода. emit пишет
   * system-note сюда же — в ОБЩИЙ объект, а не в свежую копию с диска:
   * getChat каждый раз читает диск, и параллельные копии теряют обновления
   * друг друга при очередном saveChat (заметки «пропадали» из ленты).
   */
  liveChat?: AgentChat
}
