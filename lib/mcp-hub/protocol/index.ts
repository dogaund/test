/**
 * ARCH7 §2.5 (этап 7.0): протокольные типы диалога — нижний слой.
 *
 * Слои: protocol ← defaults ← config ← (hub, agent, delegate, code-index).
 * Модуль не импортирует ничего: ни значений, ни типов. Раньше ChatMessage /
 * ToolDef / ToolCall жили в delegate/llm-client.ts (71 импортёр), и агент
 * зависел от модуля сетевого клиента делегата. llm-client.ts, capabilities/types.ts,
 * delegate/types.ts, process-outcome.ts и anthropic-effort.ts реэкспортируют
 * эти типы для прежних потребителей.
 */

/** Служебное сообщение смены усилия рассуждений (Anthropic message effort). */
export type EffortMessage = { role: 'system'; content: ''; meta: { kind: 'effort'; effort: string } }

export type ThinkingBlock = { type: "thinking"; thinking: string; signature: string } | { type: "redacted_thinking"; data: string }

export interface ReasoningState {
  anthropicToolSearchContent?: Array<Record<string, unknown>>
  responsesToolSearchOutput?: Array<Record<string, unknown>>
  anthropicInitialConfig?: Record<string, unknown>
  anthropicEffortModel?: string
  anthropicEffortEpoch?: string
  anthropicEffortChange?: EffortMessage
  anthropicCompaction?: Array<Record<string, unknown>>
  anthropicCompactionOrigin?: 'on-demand' | 'threshold'
  responsesReasoning?: Array<Record<string, unknown>>
  responsesConfigurationUpdate?: Record<string, unknown>
  responsesInitialReasoning?: Record<string, unknown>
  thinkingBlocks?: ThinkingBlock[]
  reasoningContent?: string
  reasoningDetails?: unknown[]
  toolCallExtras?: Record<string, Record<string, unknown>>
}

/** ТЗ V39-02: структурированный исход процесса команды (код возврата, сигнал, таймаут); разбор — process-outcome.ts. */
export interface ProcessOutcome {
  /** Команда как её передала модель (без нормализации). */
  command: string
  /** Нормализованный абсолютный cwd (слэши `/`, без хвостового). */
  cwd: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  durationMs: number
  /** Ссылка на полный лог (id result-store), если вывод сохранялся. */
  logRef?: string
  /** Вывод в контексте обрезан/дайджестирован (полный — по logRef). */
  outputTruncated?: boolean
  startedAt: number
}

/**
 * Независимая размерность квоты (§1.1 TZ-quota-profiles): каждая обучается и
 * проверяется отдельно, провайдер×модель может иметь любое подмножество.
 *  - rps         — запросы за скользящую секунду (аналог rpm в секундной шкале);
 *  - rpm         — запросы за скользящую минуту;
 *  - tpm         — токены за скользящую минуту;
 *  - rph         — запросы за скользящий час (Н3);
 *  - rpd         — запросы за календарные сутки;
 *  - rpw         — запросы за календарную неделю (Н3);
 *  - tokens-day  — токены за календарные сутки (текущая «дневная квота»);
 *  - tokens-week — токены за календарную неделю.
 *
 * Н3: секунда/минута/час/сутки/неделя учитываются ОДНОВРЕМЕННО и независимо от
 * настройки окна провайдера — каждое окно со своим счётчиком и своим моментом сброса.
 */
export type QuotaDimension = "rps" | "rpm" | "tpm" | "rph" | "rpd" | "rpw" | "tokens-day" | "tokens-week"

/** Значение одной размерности, снятое из заголовков ответа. */
export interface HeaderLimit {
  limit: number
  remaining?: number
  resetMs?: number
}

/** Роль сообщения в диалоге воркера. */
export type ChatRole = "system" | "user" | "assistant" | "tool"

/** Вызов инструмента, запрошенный моделью. */
export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

/** Сообщение диалога (нейтральное к протоколу). */
export interface ChatMessage {
  messageId?: string
  meta?: { kind: 'effort'; effort: string }
  /** @deprecated State is ephemeral request data, not history. */
  economyState?: boolean
  economyWorkingSet?: boolean
  economyWorkingSetText?: string
  /** Дословный архив прошлых запросов пользователя после серверной сводки; выводится вместе с рабочим набором. */
  economyRequestArchiveText?: string
  /** Серверная сводка разрезала текущий ход: после блока нельзя вставлять сообщения, иначе сохранённые ходы теряют thinking. */
  economyInTurn?: boolean
  economyDiff?: string
  economyRecallOf?: string
  economyRecallPinned?: boolean
  economyServerCompacted?: boolean
  economyOpaque?: boolean
  /** Вложения из сжатого диапазона (серверное сжатие их теряет): подписи для строки в <state>. */
  economyAttachments?: string[]
  economyAliases?: string[]
  economyFileSnapshots?: Array<{
    path: string
    mtime: number
    size: number
    sha256: string
    start?: number
    end?: number
    /**
     * Корень проекта, чьим индексом покрыт снимок (аудит c21, B1/P0).
     * Записывается при захвате чтения; без него sync-контур раньше строил
     * индекс на path.dirname(файла) — пустую БД на подкаталог, вытеснявшую
     * реальный индекс проекта из LRU-пула. Не сериализуется провайдерами
     * (внутреннее поле, как economyCallOutcomes).
     */
    projectRoot?: string
    /**
     * ТЗ «Гибридный кодовый индекс», Точка 3: символы кодового индекса, целиком
     * покрытые чтением. Пока body_sha256 символа не менялся, сдвиг НОМЕРОВ строк
     * выше (правка чужого блока) НЕ делает наблюдение устаревшим.
     */
    symbolIds?: Array<{ id: string; qualifiedName: string; bodySha256: string }>
  }>
  economyGoal?: { text: string; messageId?: string }
  reasoningState?: ReasoningState
  thinkingBlocks?: ThinkingBlock[]
  /** Internal provenance, never serialized by provider adapters. */
  economyCallOutcomes?: Array<{call:{name:string;arguments:Record<string,unknown>};ok:boolean;process?:ProcessOutcome}>
  economyArtifactId?: string
  economyManual?: boolean
  economyEmergency?: boolean
  economyAt?: number
  economyOriginals?: ChatMessage[]
  economySource?: string
  economySummary?: string
  economyPinned?: boolean
  economyError?: boolean
  economyStale?: boolean
  /** ТЗ-5 (Ingest t=0): результат почищен/дедуплицирован при рождении — байты финальны, ретро-чистка не перекрашивает. */
  economyIngested?: boolean
  /** ТЗ-5 (S1): представление создано АВТОМАТИЧЕСКОЙ экономией — не применяется при выключенной экономии чата. */
  economyAutomatic?: boolean
  /**
   * c16 (аудит c15, P0-2): synthetic user-сообщение хаба (PERSIST_KICK или
   * эфемерное служебное уведомление) — НЕ исходное задание пользователя.
   * loop()/protectedContext()/currentContextState() пропускают его при
   * поиске цели, чтобы текст пинка не затирал настоящее ТЗ у надзирателя,
   * <state> и компактора.
   */
  economyAutoKick?: boolean
  role: ChatRole
  content: string
  /** Для role=assistant: инструменты, которые модель решила вызвать. */
  toolCalls?: ToolCall[]
  /** Для role=tool: id вызова, к которому относится результат. */
  toolCallId?: string
  /** Для role=tool: имя инструмента (для anthropic tool_result и логов). */
  toolName?: string
  /**
   * Для role=user: изображения (base64) для vision-моделей. Сериализуются в
   * image_url-блоки (openai) / image-блоки (anthropic). Прикладываются
   * воркером к результатам screenshot-инструментов при vision:full.
   */
  images?: Array<{ mimeType: string; data: string; url?: string }>
}

/** Определение инструмента для нативного tool-calling. */
export interface ToolDef {
  serverId?: string
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/**
 * Тайминги генерации, снятые в streaming-режиме (§1). null — стрима не было
 * (провайдер/мок ответил цельным JSON): вызывающая сторона откатывается на
 * wall-clock genMs, а TTFT просто не обновляется.
 */
export interface CompletionTiming {
  /** Задержка до первого токена (мс) от отправки запроса. null — нет стрима. */
  ttftMs: number | null
  /**
   * Время генерации (мс) для расчёта TPS.
   *
   * Д27: если провайдер сам сообщает время генерации (`usage.completion_time`
   * у Groq и OpenAI-совместимых), берём ЕГО — это точное значение с его стороны.
   * Иначе откатываемся на клиентский промежуток «первый→последний чанк», который
   * систематически ЗАНИЖАЕТ время (а значит завышает TPS), когда чанки приходят
   * слипшимися пачками: сеть/прокси буферизуют вывод, и мы измеряем скорость
   * доставки пачки, а не скорость генерации.
   */
  genMs: number | null
  /** Откуда взято `genMs`: замер провайдера или клиентский промежуток чанков. */
  genMsSource?: "server" | "stream"
}

export interface Completion {
  inputTransformations?: Array<Record<string, unknown>>
  contextManagement?: { appliedEdits: Array<Record<string, unknown>> }
  reasoningState?: ReasoningState
  thinkingBlocks?: ThinkingBlock[]
  cacheSavings?: number
  cost?: number
  requestAttempts?: number
  compatibilityRetries?: Record<string, number>
  apiErrors?: Record<string, number>
  responseDiagnostics?: { id: string; httpStatus?: number; mode?: "json" | "sse"; finishReason: string; frames: number; invalidJson: number; thinkingChars: number }
  text: string
  toolCalls: ToolCall[]
  usage: { inputTokens: number; contextInputTokens?: number; compactionIterations?: number; compactionOnly?: boolean; outputTokens: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number; uncachedInputTokens?: number; reasoningTokens?: number; observedCacheFields?: boolean; cacheTtl?: "5m" | "1h" | "30m" | "12h"; cacheCreation5mInputTokens?: number; cacheCreation1hInputTokens?: number; cacheCreation30mInputTokens?: number; cacheCreation12hInputTokens?: number }
  usageReported?: { input: boolean; output: boolean }
  finishReason: string
  /** Провайдер вернул блок compaction с content:null: сводки нет, история не заменяется. */
  compactionEmpty?: boolean
  /**
   * Рассуждение reasoning-модели (серверное поле или срезанный тег). Раньше
   * вычислялось и ВЫБРАСЫВАЛОСЬ — оператор не мог понять, почему модель
   * приняла решение. В историю диалога не попадает (модели не показывают
   * собственное прошлое мышление), только в журнал задачи. Пусто, если ответ
   * целиком ушёл в text аварийным запасом (Д36).
   */
  reasoning?: string
  /** Тайминги стрима для метрик скорости (§1). */
  timing: CompletionTiming
  /** Лимиты из заголовков x-ratelimit-* ответа (§2.5), если провайдер их отдал. */
  rateLimits?: Partial<Record<QuotaDimension, HeaderLimit>>
}

/** Прежнее имя ответа модели (delegate/llm-client.ts); новый код использует `Completion`. */
export type WorkerCompletion = Completion
