/**
 * Подсистема делегирования подзадач слабым LLM-воркерам (hub__delegate, ТЗ).
 *
 * Типы реестра провайдеров, контракта задачи, отчёта воркера и верификации.
 * Держим их отдельно от общих типов хаба (types.ts): у подсистемы другой
 * жизненный цикл (свой конфиг llm-providers.json) и другие секреты.
 */

import type { FileEditEntry, FileEditReport, RollbackHint } from "./file-edits"
import type { ReasoningOption } from "./models-registry"
// Бейджи бенча живут в rotation.ts (там их канонический дом и все импортёры).
// Импорт только типовой — TypeScript стирает его при компиляции, поэтому
// цикла types↔rotation в рантайме не возникает.
import type { BadgeAxes, BenchBadge } from "./rotation"
import type { QuotaDimension } from "../protocol"
export type { QuotaDimension } from "../protocol"

/** Протокол HTTP-API провайдера. */
export type ProviderProtocol = "openai" | "anthropic"

/** Насколько модель умеет распознавать изображения (маршрутизация скриншотов, §6). */
export type VisionCapability = "none" | "weak" | "full"

/** Как модель вызывает инструменты: нативным полем `tools` или эмуляцией через промпт. */
export type ToolCallingMode = "native" | "json-prompt"

/** Способности модели-воркера. */
export interface ProviderCapabilities {
  modelsDev?: "auto" | "snapshot-only" | "off"
  vision: VisionCapability
  toolCalling: ToolCallingMode
  maxContextTokens: number
  maxOutputTokens: number
  separateInputWindow?: boolean
  maxRequestTokens?: number
  maxRequestBytes?: number
  images?: { maxCount?: number; maxBytes?: number; maxPixels?: number }
  outputFloor?: number
  qualityCeilingTokens?: number
  cacheTtlSeconds?: number
  exactCount?: 'count_tokens' | 'tiktoken' | null
  serverCompaction?: import('../agent/context-policy').ServerCompaction
  serverCompactionDegradedUntil?: number
  tokenCalibration?: { epsilon: number; epsilonMin?: number; source: string; samples: number }
  pricing?: ProviderPricing
  contextManagement?: { toolClearing?: boolean; thinkingClearing?: boolean; dropBlock?: boolean; compaction?: 'anthropic-threshold' | 'anthropic-on-demand' | 'openai-responses'; beta?: string; minimumTriggerTokens?: number }
}

/**
 * Д28: канонические границы таймаута ОДНОГО запроса к провайдеру.
 *
 * Живут здесь (а не в providers-config), потому что этот модуль не тянет
 * `node:fs` и потому импортируется и сервером, и клиентской формой настроек.
 * Раньше форма держала собственную копию дефолта и по ошибке подставляла в неё
 * МИНИМУМ (1000 мс) вместо дефолта (60 000 мс) — из-за чего в конфиг уезжал
 * таймаут в 1 с, обрывавший запросы раньше, чем провайдер успевал ответить.
 * Один источник правды исключает повторение этого рассинхрона.
 */
export const REQUEST_TIMEOUT_DEFAULT_MS = 60_000
/**
 * Нижняя граница валидатора. Это ЗАЩИТА ОТ ОПЕЧАТКИ, а не рабочее значение:
 * реальные ответы занимают сотни миллисекунд и больше, поэтому таймаут около
 * минимума почти гарантированно рвёт живые запросы. Не использовать как дефолт.
 */
export const REQUEST_TIMEOUT_MIN_MS = 1_000

/**
 * Д29: параметры автоматического вывода таймаута из ВЫУЧЕННОЙ скорости.
 *
 * Запас на установку соединения и первый токен: сюда попадают DNS/TLS, очередь
 * на стороне провайдера и prefill промпта, которые от скорости генерации не
 * зависят и потому прибавляются, а не масштабируются.
 */
const REQUEST_TIMEOUT_TTFT_BUDGET_MS = 15_000
/**
 * Множитель на время генерации. Наблюдаемый TPS — среднее (EWMA), а отдельный
 * запрос может идти существенно медленнее среднего: холодный старт, загрузка
 * провайдера, длинный промпт. Троекратный запас покрывает этот разброс.
 */
const REQUEST_TIMEOUT_SPEED_SAFETY = 3
/**
 * Нижняя граница ВЫВЕДЕННОГО таймаута. Отдельно от REQUEST_TIMEOUT_MIN_MS:
 * даже у очень быстрой модели запрос не должен обрываться раньше этого срока,
 * иначе единичная сетевая задержка превращается в ложный провал.
 */
const REQUEST_TIMEOUT_DERIVED_FLOOR_MS = 20_000

/**
 * Д29: таймаут одного запроса, выведенный из выученной скорости эндпоинта.
 *
 * Зачем: фиксированный таймаут одинаково неправ в обе стороны. Для быстрой
 * модели (наблюдалось до 1400 ток/с) 60 с означает, что ЗАВИСШИЙ запрос держит
 * слот параллелизма в разы дольше, чем нужно, и отодвигает переключение на
 * другой эндпоинт. Выведенное значение освобождает слот раньше.
 *
 * Настроенный `configuredMs` трактуется как ПОТОЛОК, а не как цель: пользователь
 * задал верхнюю границу ожидания, и превышать её автоматика не имеет права.
 * Поэтому вывод способен только ужать таймаут, никогда — растянуть.
 *
 * Без данных о скорости (`tps <= 0` — новый эндпоинт, рестарт, провалившиеся
 * пробы) возвращается `configuredMs` без изменений: гадать на пустом месте
 * опаснее, чем подождать по настройке.
 */
/**
 * Д68: задача — ПРЯМОЕ обращение, если оркестратор назвал и провайдера, и модель.
 * Такая задача не встаёт в очередь за удержаниями пула: распределять нечего,
 * важно лишь, отвечает ли named-пара сейчас (см. ветку прямой пробы в service.ts).
 *
 * Условие живёт здесь, а не дублируется по месту: ветка планировщика, проекция
 * списка задач и проекция деталей обязаны понимать «прямое» ОДИНАКОВО, иначе в
 * панели появится лейбл «direct» у задачи, которая на самом деле шла через пул
 * (или наоборот — прямая задача останется без пометки).
 */
export function isDirectCall(task: { requestedProvider?: string | null; request: { model?: string | null } }): boolean {
  return task.requestedProvider != null && task.request.model != null
}

export function deriveRequestTimeoutMs(args: {
  /** Настроенный таймаут — потолок и значение по умолчанию. */
  configuredMs: number
  /** Выученная скорость эндпоинта, ток/с. 0 или меньше — данных нет. */
  tps: number
  /** Бюджет вывода для этого запроса, токены. */
  maxOutputTokens: number
}): number {
  const { configuredMs, tps, maxOutputTokens } = args
  if (!Number.isFinite(tps) || tps <= 0) return configuredMs
  if (!Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) return configuredMs

  const genMs = (maxOutputTokens / tps) * 1000 * REQUEST_TIMEOUT_SPEED_SAFETY
  const derived = REQUEST_TIMEOUT_TTFT_BUDGET_MS + genMs
  // Округляем вверх до секунды: в логах и предупреждениях круглые значения
  // читаются однозначно, а лишние миллисекунды ни на что не влияют.
  const rounded = Math.ceil(Math.max(derived, REQUEST_TIMEOUT_DERIVED_FLOOR_MS) / 1000) * 1000
  return Math.min(rounded, configuredMs)
}

/** Ограничения обращения к провайдеру (таймаут, параллелизм, rate limit). */
export interface ProviderLimits {
  requestTimeoutMs: number
  maxConcurrent: number
  /** Лимит запросов в минуту. 0 = без лимита. Легаси-поле; дублируется в declaredLimits.rpm. */
  rpm: number
  /**
   * Д72: объявленные лимиты УРОВНЯ ПРОВАЙДЕРА — ЕДИНОЕ значение на все ключи
   * провайдера (free-tier лимит одинаков для каждого ключа). Действует как
   * ДЕФОЛТ для моделей, которые не объявили собственный `model.declaredLimits`.
   * Приоритет разрешения размерности: model.declaredLimits > limits.declaredLimits.
   * УЧЁТ расхода при этом ведётся ОТДЕЛЬНО ДЛЯ КАЖДОГО КЛЮЧА (per-key счётчик),
   * а не суммарно по провайдеру: два ключа = два независимых счёта против одного
   * и того же объявленного числа. Ключи — любые размерности квоты, значения >0.
   */
  declaredLimits?: Partial<Record<QuotaDimension, number>>
  /**
   * Окно квоты провайдера (§квоты): период, по которому провайдер считает
   * дневные/недельные лимиты токенов. Сами лимиты НЕ задаются вручную —
   * хаб выучивает их автоматически, ловя квотные 429 и запоминая, сколько
   * токенов успел потребить эндпоинт в текущем окне.
   */
  quotaWindow: "day" | "week"
  /** Час (UTC, 0–23), в который провайдер сбрасывает окно квоты. Настройка оператора. */
  quotaResetHour: number
  /** День недели сброса для quotaWindow="week" (ISO: 1=пн … 7=вс). */
  quotaResetDay: number
  /**
   * Порог «мягкого» лимита (§квоты): если текущая скорость генерации падает ниже
   * slowdownFactor × лучшей скорости эндпоинта в текущем окне — эндпоинт
   * помечается throttled (замедлен квотой) и депроритизируется. 0 = выключено.
   */
  slowdownFactor: number
}

/** Стоимость токенов (игнорируется при freeTokens: true). */
export interface ProviderPricing {
  inputPer1M: number
  outputPer1M: number
  cacheReadPer1M?: number
  cacheWritePer1M?: number
  cacheReadMultiplier?: number
  cacheWriteMultiplier?: number
  source?: "manual" | "models.dev"
  updatedAt?: string | null
}

/**
 * Стратегия выбора пары (модель × ключ) внутри провайдера и между провайдерами.
 *  - failover        — держимся одной пары, уходим на следующую при деградации;
 *  - round-robin     — по кругу;
 *  - least-latency   — минимальная средняя задержка ответа;
 *  - fastest-tokens  — максимальная скорость генерации (токены/сек);
 *  - adaptive-speed  — «умный» дефолт: сперва равномерно калибруем все пары,
 *                      затем трафик преобладает у быстрейших (токены/сек), но
 *                      доля исследования периодически перепроверяет остальных.
 */
export type RotationStrategy = "failover" | "round-robin" | "least-latency" | "fastest-tokens" | "adaptive-speed"

/**
 * Одна модель провайдера. У провайдера может быть несколько моделей: они
 * по-разному отвечают, поэтому здоровье/статистика/probe ведутся по каждой.
 */
export interface ProviderModel {
  outputFloor?: number
  qualityCeilingTokens?: number
  cacheTtlSeconds?: number
  serverCompaction?: import('../agent/context-policy').ServerCompaction
  contextCapabilitiesCheckedAt?: number
  toolClearing?: boolean
  thinkingClearing?: boolean
  exactCount?: 'count_tokens' | 'tiktoken' | null
  /** Идентификатор модели в API провайдера (напр. "glm-5.2"). */
  id: string
  /** Необязательная человекочитаемая метка. */
  label?: string
  /** Размер контекстного окна в токенах (если известен). */
  contextTokens?: number
  /**
   * Д76: РЕАЛЬНЫЙ предел окна, названный самим эндпоинтом в теле 400, и потому
   * старший над любым паспортом — и конфигом, и реестром.
   *
   * Отдельное поле, а не правка `contextTokens`, ровно из-за Д46: реестр
   * models.dev перекрывает `contextTokens` при КАЖДОЙ нормализации безусловно,
   * поэтому выученное значение, записанное туда, было бы затёрто завышенным на
   * первой же перезагрузке конфига. Здесь оно живёт неприкосновенно, а
   * normalizeModels зажимает по нему contextTokens/maxOutputTokens после
   * применения реестра.
   *
   * Выставляется АВТОМАТИЧЕСКИ (markModelContextLimit) при 400 вида «maximum
   * context length is N tokens». Руками задавать не нужно, но можно: значение
   * трактуется как «проверено опытом» и понижает паспорт, никогда не повышая.
   */
  verifiedContextTokens?: number
  /** Участвует ли модель в ротации. */
  enabled: boolean
  /** Переопределение vision-способности (иначе берётся из capabilities). */
  vision?: VisionCapability
  /**
   * Умеет ли модель tool calling. `undefined` = неизвестно, и модель считается
   * умеющей: подавляющее большинство умеет, а пессимизм по умолчанию исключил бы
   * из пула всё, про что данных пока нет.
   *
   * `false` выставляется АВТОМАТИЧЕСКИ при 400 «tool calling is not supported» и
   * сохраняется в конфиг. Воркер всегда отправляет инструменты, поэтому такая
   * модель непригодна как воркер вообще, и выбирать её повторно — гарантированно
   * потратить попытку впустую (наблюдалось на Groq `allam-2-7b`).
   */
  supportsTools?: boolean
  /** Переопределение лимита выходных токенов. */
  maxOutputTokens?: number
  /** Переопределение таймаута запроса (мс). Иначе берётся limits.requestTimeoutMs провайдера. */
  requestTimeoutMs?: number
  /** Переопределение цены (иначе берётся из pricing провайдера). */
  pricing?: ProviderPricing
  /**
   * Н8: известные оператору лимиты модели (из документации/личного кабинета).
   * Засеваются в профиль пары при инициализации с source="declared"
   * (приоритет: declared > headers > 429-EWMA), чтобы пустой профиль не
   * стартовал «вслепую» и не пробивал блок до первого 429/заголовка.
   * Ключи — любые размерности квоты (rpm/tpm/rph/rpd/rpw/tokens-day/tokens-week),
   * значения — лимит (>0). Значения ≤0/пустые игнорируются.
   *
   * Д34: ЕДИНСТВЕННЫЙ источник лимитов модели. Здесь же живёт и минутный лимит,
   * который раньше дублировался отдельным полем `model.rpm`: его читал троттлинг
   * провайдера, а профиль модели — только `declaredLimits`, поэтому правка одного
   * поля молча не влияла на второй механизм. Легаси-`rpm` из старых конфигов
   * складывается сюда при разборе (см. foldLegacyRpm), а `limits.rpm` провайдера
   * остаётся значением ПО УМОЛЧАНИЮ для моделей, которые лимит не объявляют.
   */
  declaredLimits?: Partial<Record<QuotaDimension, number>>
  /**
   * Выбранная оператором глубина размышления. Одно поле на все три вида
   * управления: для `effort` — строка из reasoningOptions.values, для `toggle` —
   * "on"/"off", для `budget_tokens` — число токенов.
   *
   * `undefined` = «по умолчанию провайдера»: в запрос НЕ уходит ничего. Это
   * третье состояние принципиально, поэтому toggle в UI тоже показывается
   * селектом, а не переключателем.
   *
   * Допустимость значения проверяется в normalizeModels против reasoningOptions
   * и сбрасывается, если модель сменила набор в снимке реестра.
   */
  reasoningEffort?: string | number
  /**
   * АВТОПАРАМЕТР (реестр models.dev): чем у модели можно управлять при
   * размышлении. Заполняется в normalizeModels по образцу contextTokens/vision,
   * руками не задаётся. Нужен UI, чтобы показать реальные уровни модели и не
   * тянуть реестр на клиент. Отсутствие поля = управления нет, контрол скрыт.
   */
  reasoningOptions?: ReasoningOption[]
}

/**
 * Один API-ключ провайдера. Пул ключей позволяет держать несколько
 * одновременно и переключаться при ошибках/лимитах/деградации. Секрет НЕ
 * хранится — только ИМЯ env-переменной.
 */
export interface ProviderKey {
  /** Стабильный идентификатор записи ключа внутри провайдера. */
  id: string
  /** Необязательная метка ("prod", "backup"…). */
  label?: string
  /** ИМЯ env-переменной с ключом (не сам ключ). */
  apiKeyEnv: string
  /**
   * Сырой API-ключ, введённый оператором напрямую (опционально). Если задан —
   * используется в приоритете над `apiKeyEnv`. По просьбе оператора секрет
   * хранится прямо в llm-providers.json и отдаётся в UI (за guard-ом дашборда).
   */
  apiKey?: string
  /** Участвует ли ключ в ротации. */
  enabled: boolean
  /**
   * Д72: ИМЯ env-переменной с ORG ADMIN-ключом для выделенного limits-API
   * (OpenAI `/organization/.../rate_limits`). Отдельный от инференс-ключа и
   * опциональный — без него автозаполнение падает на заголовки.
   */
  adminApiKeyEnv?: string
  /** Д72: project_id для limits-API (OpenAI требует его в пути запроса). */
  projectId?: string
}

/**
 * Запись провайдера из llm-providers.json. Секрет НЕ хранится: `apiKeyEnv` —
 * ИМЯ переменной окружения, откуда берётся ключ в рантайме.
 *
 * Поля `model`/`apiKeyEnv` — «первичные» (для обратной совместимости и как
 * дефолт); полные пулы лежат в `models[]` и `keys[]`. Нормализация конфига
 * гарантирует, что первичные значения всегда представлены и в обоих массивах.
 */
export interface LLMProvider {
  /** Уникальный slug [a-z0-9-]. */
  id: string
  label: string
  protocol: ProviderProtocol
  /** Account authorization via the browser instead of an API key. */
  accountAuth?: "chatgpt"
  /** Undefined and auto enable capability discovery. */
  promptCaching?: "auto" | false | "5m" | "1h"
  reasoningRoundTrip?: import("./capabilities/types").CapabilityProfile["reasoning"]["roundTrip"]
  capabilityOverrides?: import("./capabilities/types").CapabilityPatch
  /**
   * Д44: имя XML-тега рассуждения для кастомного эндпоинта (напр. "think").
   *
   * Нужно ТОЛЬКО когда сервер не выносит рассуждение в отдельное поле и не
   * назван среди тегов автоопределения. Ровно так же это устроено в opencode и
   * AI SDK (`extractReasoningMiddleware({ tagName })`): там тег ВСЕГДА задаётся
   * явно и ровно один — никакого угадывания.
   *
   * Заданный тег срезается ПО ВСЕМУ тексту (как в AI SDK), тогда как
   * автоопределение — только в начале: явная настройка означает «я знаю, что
   * эта модель так пишет», а автоматика обязана быть осторожной.
   */
  reasoningTag?: string
  /** Д44: модель опускает открывающий тег и начинает сразу с рассуждения. */
  reasoningStartsOpen?: boolean
  baseUrl: string
  /** ИМЯ env-переменной с первичным ключом (не сам ключ). */
  apiKeyEnv: string
  /** Сырой первичный ключ (опционально). Приоритетнее `apiKeyEnv` в рантайме. */
  apiKey?: string
  /** Первичная модель (дефолт). */
  model: string
  enabled: boolean
  freeTokens: boolean
  /** Включён при общей настройке прокси, если явно не отключён. */
  useProxy?: boolean
  /**
   * Настройки фоновых проб ЭТОГО провайдера (§пробы). Позволяют беречь дневной
   * лимит (RPD): можно выключить пробы совсем или задать редкий интервал —
   * планировщик разносит пробы эндпоинтов во времени, чтобы не бить все модели
   * и ключи разом. Дефолт: включены, 1 проба в час на эндпоинт (модель × ключ).
   */
  probes: ProviderProbeSettings
  /** Пул моделей провайдера (включает первичную). */
  models: ProviderModel[]
  /** Пул API-ключей провайдера (включает первичный). */
  keys: ProviderKey[]
  /** Стратегия ротации моделей/ключей внутри провайдера. */
  rotation: RotationStrategy
  capabilities: ProviderCapabilities
  limits: ProviderLimits
  pricing: ProviderPricing
}

/**
 * Настройки фоновых проб на уровне ОДНОГО провайдера (§пробы). Отдельно от
 * глобальной секции `probes` (ProbeSettings): та задаёт общие параметры хаба
 * (промпт, потолок адаптивного интервала, порог стабильности), а эта — политику
 * частоты для конкретного провайдера, чтобы не выедать его дневной лимит (RPD).
 */
export interface ProviderProbeSettings {
  /** Фоновые пробы этого провайдера включены (дефолт true). */
  enabled: boolean
  /** Интервал пробы одного эндпоинта (модель × ключ), минуты (дефолт 60, диапазон 1..1440). */
  intervalMinutes: number
  /**
   * Предполётная проба (§пробы preflight): перед взятием задачи в работу сделать
   * короткий пробный вызов выбранного провайдера, если его замер устарел. При
   * провале пробы провайдер исключается и берётся следующий кандидат. Работает и
   * для бесплатных, и для платных. Дефолт false (лишний вызов = расход RPD).
   */
  preflightEnabled: boolean
  /**
   * Порог «актуальности» замера для предполётной пробы, минуты: если последний
   * успешный замер/использование свежее порога — пробу пропускаем. Дефолт 60,
   * диапазон 1..1440.
   */
  preflightFreshnessMinutes: number
}

/** Общие дефолты бюджетов задач. */
export interface DelegateDefaults {
  maxIterations: number
  maxRetries: number
  taskTimeoutMs: number
  maxPoolConcurrency: number
}

/**
 * Настройки активных проб (§пробы): фоновые замеры скорости эндпоинтов пула
 * коротким тестовым промптом, чтобы свежая скорость была известна ДО
 * переключения. Глобальные для хаба (секция `probes` llm-providers.json).
 */
export interface ProbeSettings {
  /** Глобальный вкл/выкл активных проб. */
  enabled: boolean
  /** Базовый интервал проб эндпоинта, мс (дефолт 60 с). */
  intervalMs: number
  /** Потолок адаптивного интервала при стабильных замерах, мс (дефолт 15 мин). */
  maxIntervalMs: number
  /** Порог «стабильности» замера: отклонение TPS в процентах (дефолт 25). */
  stabilityPct: number
  /** Тестовый промпт пробы (дефолт "hi"). */
  prompt: string
}

/**
 * Ссылка на ЭНДПОИНТ — атомарную единицу ротации (§0): тройка
 * провайдер × модель × ключ. Отмеченный лист дерева в UI пула.
 */
export interface EndpointRef {
  providerId: string
  model: string
  keyId: string
}

/**
 * Веса компонентов score-функции adaptive-speed (§1.6). Конфигурируются на
 * уровне пула; перед применением нормируются к сумме 1 (значения ≥ 0).
 */
export interface ScoreWeights {
  /** Вес скорости генерации (TPS). */
  tps: number
  /** Вес отзывчивости (TTFT). */
  ttft: number
  /** Вес надёжности (доля успехов). */
  reliability: number
  /** Вес свежести замера (confidence по возрасту). */
  recency: number
}

/**
 * 2.1: режим расходования календарного бюджета окна пула. `burst` — свободно
 * (дефолт), `steady` — не превышать целевой темп окна × 1.5.
 */
export type PoolBudgetMode = "burst" | "steady"

/**
 * Роль пула. Пулы системные и не добавляются оператором:
 *
 *  - `workers` — «LLM воркеры», исполнители: делают работу инструментами.
 *  - `router`  — «ROUTER», оркестраторы: получают инструменты заказчика И
 *    возможность раздавать подзадачи воркерам (`call_worker`).
 *  - `vision`  — «VISION», модели-«глаза»: распознают картинки из
 *    tool-результатов для рабочих моделей без зрения (TZ.md часть 2). Пустой
 *    или выключенный пул — мягкий откат на vision-модели пула воркеров.
 *
 * Роль — источник истины о назначении пула (раньше это угадывалось по
 * `isDefault`, что не позволяло различить системные пулы).
 */
export type PoolRole = "workers" | "router" | "vision" | "summary"

/** Подзадача, которую оркестратор из пула ROUTER передаёт воркеру. */
export interface RouterSubtask {
  /** Формулировка подзадачи для исполнителя. */
  task: string
  /**
   * Имена инструментов, разрешённых воркеру на этой подзадаче. Пусто/не задано —
   * воркеру передаётся весь набор инструментов исходной задачи. Роутер НЕ может
   * расширить набор: список пересекается с инструментами заказчика.
   */
  tools?: string[]
}

/** Результат одной подзадачи, возвращаемый оркестратору. */
export interface RouterSubtaskResult {
  task: string
  status: TaskStatus
  /** Итог работы воркера (его `summary`). */
  summary: string
  /** Кто исполнял — чтобы оркестратор видел разброс качества по моделям. */
  provider?: string
  model?: string
  /** Причина, если подзадача не удалась. */
  error?: string
}

/**
 * Пул ротации (§5): именованный набор эндпоинтов + стратегия выбора и её
 * настройки. Задачи (воркеры) привязываются к пулу, а не к провайдеру/модели.
 * Секретов не хранит — только ссылки на id провайдеров/моделей/ключей.
 */
export interface RotationPool {
  /** SUMMARY only: exclude providers without an explicit freeTokens label. */
  freeOnly?: boolean
  /** Уникальный slug [a-z0-9-]. */
  id: string
  name: string
  /**
   * Роль пула. Пул `router` НЕ имеет собственных настроек ротации: стратегия,
   * sticky, лестница контекста и прочее берутся из пула воркеров (решение
   * заказчика — «общие с пулом воркеров»), поэтому одноимённые поля этой
   * записи для роли `router` не читаются.
   */
  role: PoolRole
  /** Стратегия выбора эндпоинта внутри пула. */
  strategy: RotationStrategy
  /** Доля исследования в рабочей фазе adaptive-speed (0..1, дефолт 0.1). */
  exploreRatio: number
  /**
   * Веса компонентов score-функции adaptive-speed (§1.6), конфигурируемые
   * оператором на уровне пула. При отсутствии — дефолт (0.6/0.2/0.15/0.05).
   * Перед применением веса нормируются к сумме 1.
   */
  scoreWeights?: ScoreWeights
  /** Sticky в рамках задачи (§3.3): без нужды эндпоинт не меняется (дефолт true). */
  sticky: boolean
  /** Успехов на эндпоинт для завершения фазы калибровки (дефолт 3). */
  warmupSuccesses: number
  /**
   * Пул включён (дефолт true). Выключенный пул не участвует в выборе для новых
   * задач: resolvePool() подменяет его пулом «по умолчанию». Пул «по умолчанию»
   * выключить нельзя (инвариант нормализации).
   */
  enabled: boolean
  /**
   * Контекстная ось воркера (workerModeOf): true — кривая порогов economy,
   * false — quality. Сжатие окна ContextEngine (профиль worker CONTEXT_TABLE,
   * ARCH7 7.3) работает при любом значении: пре-флайт обязан уместить запрос.
   * Чат в режиме экономии принудительно включает true для своих подзадач.
   */
  autoCompressHistory: boolean
  /*
   * ARCH7 7.6 (долг 7.3): мёртвые поля бывшей лестницы К1/К4 (contextSoftFactor,
   * toolResultBudgetRatio, summaryMinRatio, noteIntervalIterations) удалены — на
   * воркер они не влияли и на s2. Миграция: нормализация пула их отбрасывает,
   * следующая запись llm-providers.json сохраняет пул без них.
   */
  /**
   * Н4: порог ожидания освобождения лимита (мс). Если `select()` не нашёл
   * пригодного эндпоинта, но ближайшее освобождение (снятие удержания/breaker)
   * наступит в пределах этого порога — задача возвращается в очередь с
   * отложенным стартом (событие `hold_wait`), а не падает `no_provider`.
   * Дольше порога — честный провал с диагностикой. Дефолт 90000 мс.
   */
  maxHoldWaitMs: number
  /**
   * 2.1: режим расходования КАЛЕНДАРНОГО бюджета окна (день/неделя).
   *
   *  - `burst` (дефолт, совместим с прежним поведением) — тратим свободно,
   *    от блокировок защищает только минутный пейсер (Н9);
   *  - `steady` — мягкое выравнивание: к моменту t окна разрешено израсходовать
   *    не больше `лимит × доля_прошедшего_времени × 1.5`. Дневная квота не
   *    выгорает за первый час и доживает до конца окна. Превышение целевого
   *    темпа не проваливает задачу — она ждёт (синергия с Н4: `hold_wait`).
   */
  budgetMode: PoolBudgetMode
  /** Отмеченные эндпоинты пула (листья дерева). */
  endpoints: EndpointRef[]
  /**
   * Явно исключённые оператором эндпоинты (только для пула «по умолчанию»):
   * авто-добавление непокрытых включённых эндпоинтов их пропускает — иначе
   * снятие галочки в дефолт-пуле мгновенно откатывалось бы нормализацией.
   */
  excludedEndpoints?: EndpointRef[]
  /** Пул «по умолчанию»: автосоздан миграцией, не удаляется. */
  isDefault: boolean
}

/** Разобранный и провалидированный конфиг llm-providers.json. */
export interface LLMProvidersConfig {
  providers: LLMProvider[]
  defaults: DelegateDefaults
  /** Пулы ротации (§5). Всегда есть как минимум пул «по умолчанию» (миграция). */
  pools: RotationPool[]
  /** Настройки активных проб (§пробы). */
  probes: ProbeSettings
}

/** Статус здоровья провайдера (последний probe / автоматика circuit breaker). */
/**
 * P2 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P2): "blocked" — 403 с НЕ-JSON телом (HTML/страница
 * блокировки Cloudflare, геоблок региона) — отдельно от "no-key" (401/403 с JSON-телом,
 * настоящая проблема ключа/тарифа). См. classifyError() в service-quotas.ts.
 * P5 (§5.2 P5): "provider-busy" — 429 "service overload" (providerCode 1305 / текст
 * "overload") — временная перегрузка провайдера, отдельно от "quota"/"rate-limited".
 */
export type ProviderHealth = "ok" | "no-key" | "error" | "rate-limited" | "quota" | "blocked" | "provider-busy" | "unknown"

/**
 * Публичная (безопасная для UI/API) проекция провайдера: ключ никогда не
 * сериализуется, отдаётся только имя env-переменной и флаг «переменная задана».
 */
export interface ProviderPublic extends Omit<LLMProvider, "keys"> {
  /** Задана ли хотя бы одна env-переменная ключа в текущем окружении. */
  keyPresent: boolean
  health: ProviderHealth
  /** Человекочитаемая причина статуса error/rate-limited (без секретов). */
  healthDetail?: string
  /** Сессионные счётчики провайдера (см. usage-stats delegate). */
  stats: ProviderRuntimeStats
  /** Пул ключей с флагом наличия секрета (сам секрет не сериализуется). */
  keys: ProviderKeyPublic[]
  /** Здоровье/статистика по каждой модели. */
  modelHealth: ModelHealth[]
  /** Статистика по парам модель × ключ (§ротация). */
  pairStats: PairRuntimeStats[]
}

/** Публичная проекция ключа: только имя env и флаг наличия секрета. */
export interface ProviderKeyPublic extends ProviderKey {
  keyPresent: boolean
  health: ProviderHealth
  healthDetail?: string
}

/**
 * Публичная телеметрия ОДНОЙ размерности квоты (§4.1 TZ-quota-profiles) для
 * UI/API. limit — общий выученный лимит пары провайдер×модель; used/heldUntil —
 * потребление и удержание ЭТОГО ключа (P3: обучение общее, потребление раздельное).
 */
export interface QuotaDimStatsPublic {
  dimension: QuotaDimension
  /** Выученный лимит профиля пары (0 = ещё не пойман). */
  limit: number
  /** Сколько раз ловили 429 этой размерности (для source="headers" не растёт). */
  hits: number
  /** Откуда лимит: обучение по 429, заголовки x-ratelimit-* или ручной ввод оператора (Н8). */
  source: "429" | "headers" | "declared"
  /** Н8: ручной 0 = размерность безлимитна (enforcement не блокирует, обучение по оси заморожено). */
  unlimited?: boolean
  /** Потребление ЭТОГО ключа в текущем окне размерности. */
  used: number
  /** Удержание этого ключа по размерности (epoch ms, 0 = нет). */
  heldUntil: number
  /** Конец текущего окна размерности (epoch ms). */
  resetAt: number
  /**
   * Д73: последнее значение ОТ КАЖДОГО источника отдельно (в дополнение к
   * победившему `limit`/`source`). Для бейджей «все известные значения» в форме.
   */
  bySource?: Partial<Record<"429" | "headers" | "declared", { limit: number; updatedAt: number }>>
  /**
   * Д73: если задано — суммарное потребление ключа, при котором 429 был признан
   * ОБЩИМ лимитом провайдера (а не этой модели). Сигнал оператору задать
   * провайдерский лимит вручную. Модель при этом НЕ пессимизируется.
   */
  accountWideHint?: number
}

/**
 * Квотная телеметрия эндпоинта/модели (§квоты): потребление текущего окна,
 * автообученный лимит (по пойманным квотным 429) и «мягкое» замедление.
 * Лимиты НЕ задаются вручную — только автообучение.
 */
export interface QuotaStats {
  /** Токены, потреблённые эндпоинтом в текущем окне квоты. */
  windowTokens: number
  /** Автообученный лимит токенов на окно (0 = лимит ещё не пойман). EWMA по квотным 429. */
  learnedQuotaTokens: number
  /** Сколько раз ловили квотный лимит (уверенность автообучения). */
  quotaHits: number
  /** До какого момента эндпоинт удерживается из-за квоты (epoch ms). 0 = не удерживается. */
  quotaHeldUntil: number
  /** Ближайший сброс окна квоты (epoch ms) по настройкам провайдера. */
  windowResetAt: number
  /** Эндпоинт замедлен «мягким» лимитом: TPS упал ниже порога от лучшей скорости окна. */
  throttled: boolean
  /** Автообученная скорость (ток/с) в замедленном режиме. 0 = не замерялась. */
  throttledTps: number
  /** Токены, потраченные на активные пробы (§пробы), накопительно. */
  probeTokens: number
  /**
   * Многомерные квоты (§4.1 TZ-quota-profiles): только размерности с limit>0
   * или used>0 (P5 — отсутствующие не показываются). Обратная совместимость:
   * старые поля выше сохранены; `dims` — новая детализация rpm/tpm/rpd/….
   */
  dims: QuotaDimStatsPublic[]
}

/** Агрегированное здоровье модели (по всем её ключам). */
export interface ModelHealth {
  model: string
  health: ProviderHealth
  healthDetail?: string
  avgLatencyMs: number
  /** Средняя скорость генерации модели (токены/сек) по всем её ключам. 0 — не измерена. */
  avgTps: number
  /**
   * Медианная скорость генерации (токены/сек) по недавним замерам — устойчива
   * к шумовым выбросам мгновенного TPS коротких генераций (в отличие от EWMA
   * avgTps). Главная метрика для отображения. 0 — ещё нет замеров окна.
   */
  medianTps: number
  /**
   * Тренд скорости — скользящая медиана 5 последних валидных замеров из журнала
   * событий (та же оценка, что и линия тренда на графике). Считается из того же
   * источника, что и график, поэтому число в бейдже совпадает с «тренд (медиана
   * 5)» в окне графика за сутки. 0 — замеров ещё не было.
   */
  trendTps: number
  /** Момент самого свежего замера скорости (проба или задача), epoch ms. 0 — замеров не было. */
  lastSampleAt: number
  tasksDone: number
  tasksFailed: number
  /**
   * Максимум breakerOpenUntil по ключам модели (epoch ms). 0 = брейкер закрыт.
   * >now означает АКТИВНУЮ блокировку прямо сейчас (напр. свежий 429): UI по нему
   * отличает действующий rate-limit от старой памяти о прошлой ошибке.
   */
  breakerOpenUntil: number
  /** Квотная телеметрия модели, агрегированная по её ключам (§квоты). */
  quota: QuotaStats
  /**
   * ТЗ бенча §4: бейдж последнего прогона (reference/capable/basic/weak/dead)
   * или null (unrated). Одинаков для всех ключей модели — берётся с любой пары.
   */
  benchBadge?: BenchBadge | null
  /**
   * ТЗ бенча §4: числители осей бейджа {p,k,r}. Знаменатели фиксированы дизайном
   * сит: P/6 (протокол), K/6 (знания), R/8 (рассуждение). null — оси недоступны.
   */
  benchAxes?: BadgeAxes | null
  /**
   * ТЗ бенча §3а: у модели есть пара, отложенная по лимиту/инфре и ждущая
   * дотеста (quota-deferred/dead-candidate). Это НЕ вердикт — при «Пуске» или
   * автодоиспытании прогон продолжится. UI показывает «ждёт дотеста» вместо
   * бейджа. Приоритетнее benchBadge, если он ещё от прошлого прогона.
   */
  benchPending?: boolean
}

/** Рантайм-статистика одной пары модель × ключ. */
export interface PairRuntimeStats {
  model: string
  keyId: string
  keyPresent: boolean
  health: ProviderHealth
  healthDetail?: string
  /** Экспоненциально сглаженная средняя задержка ответа, мс. */
  avgLatencyMs: number
  /**
   * Экспоненциально сглаженная скорость генерации (токены/сек) на реальных
   * вызовах. 0 — пара ещё не измерялась (warm-up). Главная метрика скорости.
   */
  avgTps: number
  /**
   * Медианная скорость (токены/сек) по недавним замерам окна — устойчива к
   * выбросам, используется для отображения вместо шумного avgTps.
   */
  medianTps: number
  /** Экспоненциально сглаженный TTFT (time to first token), мс. 0 — не измерялся. */
  avgTtftMs: number
  tasksDone: number
  tasksFailed: number
  workerTokens: number
  consecutiveFailures: number
  /** Открыт ли circuit breaker пары (когда, epoch ms). 0 = закрыт. */
  breakerOpenUntil: number
  lastUsedAt?: number
  /** Размер контекстного окна модели пары (токены). 0 — не задан. */
  contextTokens?: number
  /** Квотная телеметрия пары (§квоты): окно, автообученный лимит, замедление. */
  quota: QuotaStats
  /** ТЗ бенча §4: бейдж пары (reference…dead) или null (unrated). */
  benchBadge?: BenchBadge | null
  /** ТЗ бенча §4: числители осей {p,k,r}; знаменатели P/6 K/6 R/8. */
  benchAxes?: BadgeAxes | null
}

/**
 * Живая статистика одного эндпоинта пула (провайдер × модель × ключ) для UI (§6).
 * Строится из глобального стора эндпоинтов; badges дерева пула.
 */
export interface EndpointStatsPublic {
  providerId: string
  model: string
  keyId: string
  keyPresent: boolean
  health: ProviderHealth
  healthDetail?: string
  /** Скорость генерации (токены/сек), EWMA. 0 — не измерялась. */
  avgTps: number
  /** TTFT (мс), EWMA. 0 — не измерялся. */
  avgTtftMs: number
  avgLatencyMs: number
  tasksDone: number
  tasksFailed: number
  /** Открыт ли circuit breaker эндпоинта (epoch ms). 0 = закрыт. */
  breakerOpenUntil: number
  /** Д78: забанен как мёртвый до (epoch ms). 0 = не забанен. Суточный бан. */
  bannedUntil: number
  /** ТЗ бенча §4: бейдж пары (reference|capable|basic|weak|dead), null = unrated. */
  badge?: string | null
  /** ТЗ бенча §4: оси бейджа {p,k,r} последнего прогона или null. */
  badgeAxes?: { p: number; k: number; r: number } | null
  /** ТЗ бенча §4: момент присвоения бейджа (epoch ms), 0 = не присваивался. */
  badgeAt?: number
  /**
   * ТЗ бенча §3а: пара модели отложена по лимиту/инфре и ждёт дотеста
   * (quota-deferred). UI дерева пула показывает «ждёт дотеста» вместо бейджа.
   */
  benchPending?: boolean
  lastUsedAt?: number
  /** Размер контекстного окна модели эндпоинта (токены). */
  contextTokens: number
  /** Доля трафика пула за сессию (0..1) — по завершённым задачам. */
  trafficShare: number
  /** Квотная телеметрия эндпоинта (§квоты): окно, автообученный лимит, замедление. */
  quota: QuotaStats
  /** Время следующей активной пробы эндпоинта (epoch ms). 0 = проба не запланирована (§пробы). */
  nextProbeAt: number
}

/**
 * Одна запись каталога эндпоинтов для дерева выбора в UI (§5): все комбинации
 * провайдер × модель × ключ реестра с метками и признаками пригодности.
 */
export interface EndpointCatalogEntry {
  providerId: string
  providerLabel: string
  providerEnabled: boolean
  /** Провайдер с бесплатными токенами (для пресета «только бесплатные» в UI дерева). */
  providerFreeTokens: boolean
  model: string
  modelLabel: string
  modelEnabled: boolean
  keyId: string
  keyLabel: string
  keyPresent: boolean
  contextTokens: number
  /** Эффективная vision-способность модели (для дерева пула VISION). */
  vision: VisionCapability
}

/** One configured model in the Coding Agent pool, independent of key count. */
export interface AgentModelOption {
  id: string
  vision: VisionCapability
  available: boolean
  reason: string | null
  readyAt: number | null
  reasoningOptions?: ReasoningOption[]
  /** Pool-level default; a chat may override it. */
  reasoningEffort?: string | number
  maxOutputTokens?: number
}

/** Публичная проекция пула ротации с агрегатами и живыми статами (§5, §6). */
export interface RotationPoolPublic extends RotationPool {
  /** Число включённых эндпоинтов пула. */
  endpointCount: number
  /** Сколько из них сейчас пригодны (провайдер enabled, ключ есть, breaker закрыт). */
  usableCount: number
  /** Эффективный минимальный контекст по включённым эндпоинтам — узкое место (§4.5). 0 — нет эндпоинтов. */
  minContextTokens: number
  /** Живые статы по включённым эндпоинтам (для дерева и вкладки Статистика). */
  endpointStats: EndpointStatsPublic[]
}

/** Результат авто-обнаружения моделей провайдера (§discovery). */
export interface ModelDiscoveryResult {
  ok: boolean
  /**
   * Найденные модели из API провайдера. Помимо id, «паспорт» /models может
   * отдать размер контекста, лимит выходных токенов и модальности (vision и
   * т.д.) — UI подставляет их в форму модели при добавлении (§2.6 п.1).
   */
  models: Array<{
    id: string
    contextTokens?: number
    label?: string
    /** Лимит выходных токенов из /models (max_output_tokens / max_completion_tokens). */
    maxOutputTokens?: number
    /** Модальности/фичи: vision, tools/function_calling, json_mode. */
    features?: { vision?: boolean; tools?: boolean; jsonMode?: boolean }
  }>
  /** Уже присутствующие в конфиге id (чтобы UI подсветил новые). */
  known: string[]
  error?: string
}

/** Сессионные счётчики провайдера для UI (§3.1). */
export interface ProviderRuntimeStats {
  tasksDone: number
  tasksFailed: number
  workerTokens: number
  savedTokens: number
  /** Сколько задач сейчас выполняется этим провайдером. */
  inFlight: number
  /** Подряд идущих provider_error/timeout (для circuit breaker). */
  consecutiveFailures: number
}

// ---------------------------------------------------------------------------
// Контракт задачи (hub__delegate), §5
// ---------------------------------------------------------------------------

/** Тип программного верификатора этапа (§7). */
export type VerifyType = "tool_call" | "json_path" | "regex" | "script"

/** Ожидание результата в верификаторе tool_call / json_path. */
export interface VerifyExpect {
  regex?: string
  jsonPath?: string
  equals?: unknown
  contains?: string
  gt?: number
  lt?: number
}

/** Описание верификатора этапа. */
export interface StepVerify {
  type: VerifyType
  // tool_call
  tool?: string
  args?: Record<string, unknown>
  expect?: VerifyExpect
  // json_path
  path?: string
  // regex
  source?: "summary" | "artifact"
  pattern?: string
  // script
  scriptId?: string
}

/** Этап задачи с программной верификацией. */
export interface DelegateStep {
  id: string
  description: string
  verify?: StepVerify
}

/** Бюджет задачи (иначе — defaults из конфига). */
export interface DelegateBudget {
  maxIterations?: number
  maxRetries?: number
  timeoutMs?: number
}

/** Входной контракт инструмента hub__delegate. */
export interface DelegateRequest {
  task: string
  steps?: DelegateStep[]
  /** Whitelist инструментов для воркера ("server__tool"). Пусто = чистый текст. */
  tools?: string[]
  context?: string
  provider?: string
  /**
   * Пин конкретной модели: ротация выбирает ТОЛЬКО её (Д52 — воспроизводимый
   * per-model прогон вместо «кого дал ротатор»). Пусто = обычный выбор.
   *
   * Модели с `supportsTools:false` запинить нельзя: воркер всегда отправляет
   * инструменты, такой эндпоинт гарантированно отдаёт 400 и в кандидаты не
   * попадает (Д35) — задача честно упадёт no_provider, а не молча уедет на
   * другую модель.
   */
  model?: string
  /** id пула ротации (§5). Пусто = пул «по умолчанию». */
  pool?: string
  budget?: DelegateBudget
  async?: boolean
  /** Задача требует надёжного распознавания изображений (штраф weak/none-vision в сортировке, §B.2.4). */
  imageCritical?: boolean
  /** Режим brute: N параллельных попыток на freeTokens-провайдере, побеждает первая верифицированная (§C.2.2). */
  brute?: boolean
  /**
   * Внутренний билет бенч-раннера (§3 ТЗ бенча): задача принадлежит прогону,
   * ротация пускает её на пару под флагом benching. В схему инструмента
   * hub__delegate НЕ выводится — снаружи не задаётся.
   */
  benchTicket?: boolean
  /**
   * Подзадачу поставил Coding Agent, работающий в режиме ROUTER, — он САМ
   * оркестратор. Без этого признака сработала бы обычная активация ROUTER, и
   * подзадача уехала бы обратно в пул ROUTER, то есть на ту же модель, которая
   * её и раздала («делегирование самому себе»). Исполняют воркеры; и только
   * когда пул воркеров выключен, подзадача остаётся на ROUTER.
   *
   * В схему инструмента hub__delegate НЕ выводится: у внешних вызовов флаг
   * снимается в callFromEndpoint (см. manager.ts).
   */
  agentRouter?: boolean
  /** Internal caller policy, never accepted from external tool clients. */
  tokenEconomy?: boolean
  /**
   * Эндпоинт (провайдер×модель) РАЗДАЮЩЕГО: модель агента-роутера или
   * оркестратора, поставившего эту подзадачу. Пулы могут пересекаться по
   * составу, и без этого поля ротация спокойно выбирала бы для подзадачи ту же
   * модель, которая её и раздала, — наблюдалось вживую («модель сама себе
   * делегирует»). Избегание МЯГКОЕ: эндпоинт исключается из кандидатов, только
   * пока в пуле остаётся кто-то другой; последний живой эндпоинт не отвергаем.
   *
   * В схему инструмента hub__delegate НЕ выводится: у внешних вызовов поле
   * снимается в callFromEndpoint (см. manager.ts) вместе с agent_router.
   */
  avoidEndpoint?: { providerId: string; model: string }
  /**
   * ТЗ V39-06: потолок ВХОДНЫХ токенов задачи — резерв дочернего канала из
   * журнала цели агента. Внутреннее поле (agent_input_budget), снаружи не
   * задаётся; воркер не начинает запрос, который выведет вход за потолок.
   */
  maxInputTokens?: number
}

/** Эффективный бюджет задачи после расширений freeTokens (§C.2.1) + жёсткий потолок пула (§A.2.3). */
export interface EffectiveBudget {
  maxIterations: number
  maxRetries: number
  timeoutMs: number
  hardTimeoutMs: number
}

// ---------------------------------------------------------------------------
// Состояние и результат задачи
// ---------------------------------------------------------------------------

export type TaskStatus =
  | "queued"
  | "running"
  | "verifying"
  | "done"
  | "failed"
  | "escalated"
  | "cancelled"

/** Машиночитаемая причина провала. */
export type FailureReason =
  | "verification_failed"
  | "budget_exhausted"
  /**
   * Лимиты провайдеров исчерпаны на середине задачи, и лечение не помогло:
   * сжатие контекста (К2), ротация пар внутри провайдера и кросс-провайдерный
   * failover уже отработали. Отдельный код нужен, чтобы заказчик машинно
   * отличал «кончилась квота, сброс через N» от «провайдер сломан»
   * (provider_error) — прежде оба случая приходили под provider_error.
   */
  | "quota_exhausted"
  | "provider_error"
  | "timeout"
  | "cancelled"
  | "hub_restarted"
  | "no_provider"
  /**
   * Задача не принята: свободной ОЗУ не хватило бы на неё с запасом. Отдельный
   * код, а не no_provider: провайдеры как раз доступны, упёрлись в ресурс хоста.
   * Заказчик по нему машинно отличает «подожди/раздроби задачу» от «починить
   * провайдера» — лечение у этих случаев противоположное.
   */
  | "low_memory"
  /**
   * Запрос не вмещается ни в одно окно пула (или превышает токеновый лимит
   * каждой модели). Отдельный код, а не no_provider: провайдеры доступны, но
   * повтор ТОГО ЖЕ запроса бесполезен — ожидание не поможет, окно меньше
   * запроса. Заказчик по нему машинно понимает «дроби/сокращай задачу», а не
   * «подожди освобождения эндпоинта». Прежде оба случая приходили под
   * no_provider, и клиент не мог отличить ретраебельное от безнадёжного.
   */
  | "context_overflow"

export type StepStatus = "verified" | "failed" | "unverifiable" | "unverified" | "pending"

/** Результат верификации одного этапа. */
export interface StepResult {
  id: string
  status: StepStatus
  evidence?: string
  /** true — доказательство из слов воркера (json_path), а не факт. */
  weakEvidence?: boolean
}

/** Одно сообщение лога диалога воркера (для разбора задачи в UI). */
export interface WorkerLogEntry {
  /**
   * reasoning — мышление reasoning-модели: только журнал, в историю диалога не входит.
   * tool_call — Д69: НАМЕРЕНИЕ модели вызвать инструмент (имя + аргументы). Раньше
   * лог показывал только tool-результаты, из-за чего по логу нельзя было понять, что
   * именно модель просила — а без аргументов не отличить «модель спросила не то» от
   * «инструмент вернул не то».
   */
  role: "system" | "user" | "assistant" | "tool" | "reasoning" | "tool_call"
  /** Усечено до WORKER_LOG_TEXT_MAX симв. на сообщение; полную длину см. fullChars. */
  text: string
  at: number
  /** Имя инструмента для role=tool и role=tool_call. */
  tool?: string
  /**
   * Д69: аргументы tool-вызова (JSON). Только для role=tool_call.
   */
  args?: string
  /**
   * Д69: изображения, реально ушедшие модели на этом ходу (vision:full). Раньше в
   * логе оставалась лишь текстовая пометка «приложено изображение: N», и проверить,
   * ЧТО увидела модель, было невозможно — а именно это и нужно при разборе
   * vision-задач. Лог живёт в памяти (не более 200 записей на задачу), поэтому
   * объём кадров ограничен на записи (см. WORKER_LOG_IMAGE_*).
   */
  images?: Array<{ mimeType: string; data: string }>
  /**
   * Д69: исходная длина текста до усечения. Присутствует, только если текст
   * реально урезан: UI обязан честно показать, сколько символов скрыто, вместо
   * молчаливого обрыва сообщения на середине.
   */
  fullChars?: number
}

/** Д69: предел текста одного сообщения лога. Полную длину несёт fullChars. */
export const WORKER_LOG_TEXT_MAX = 20000
/** Д69: сколько кадров максимум держать в одной записи лога. */
export const WORKER_LOG_IMAGE_MAX_COUNT = 4
/**
 * Д69: предел base64-объёма ОДНОГО кадра в логе (~300 КБ бинарных данных).
 *
 * Изначально здесь стояло 2_000_000, и это была ошибка: лог держит до 200
 * записей на задачу, то есть 4 кадра × 1.5 МБ × 200 ≈ 1.6 ГБ в памяти хаба при
 * потолке контейнера 4 ГБ. Хаб уже получает OOM-kill (см. TOTAL-лимит ниже).
 */
export const WORKER_LOG_IMAGE_MAX_CHARS = 400_000

/**
 * Д69: суммарный бюджет кадров на ОДНУ задачу (~6 МБ бинарных данных).
 *
 * Лог живёт только в памяти процесса хаба, а next-server в этой песочнице
 * занимает ~2.2 ГБ из 4 ГБ и уже шесть раз был убит по OOM. Поэтому у кадров
 * обязан быть не только предел на запись, но и общий потолок на задачу: при его
 * исчерпании кадры выбрасываются из САМЫХ СТАРЫХ записей, а текст сообщений
 * остаётся нетронутым — диагностика важнее картинок.
 */
export const WORKER_LOG_IMAGE_TOTAL_MAX_CHARS = 8_000_000

/** Компактный ответ оркестратору (§5.2). */
export interface DelegateResponse {
  task_id: string
  status: TaskStatus
  provider: string | null
  /** Модель, которой (в итоге) выполнялась задача. */
  model?: string | null
  steps: StepResult[]
  summary: string
  artifacts?: Record<string, string>
  usage: {
    iterations: number
    workerTokens: number
    cacheReadInputTokens?: number
    cacheCreationInputTokens?: number
    reasoningTokens?: number
    cacheSavings?: number
    cost?: number
    free: boolean
    /** Сколько brute-попыток стартовало (§C.2.3). */
    bruteAttempts?: number
    /** Номер победившей brute-попытки (1-based). */
    winner?: number
  }
  /** brute запрошен, но провайдер не freeTokens — проигнорирован (§C.2.2). */
  bruteIgnored?: boolean
  /** Проставляется, если vision-инструменты были подменены (§6). */
  visionDowngraded?: boolean
  /** Для провала/эскалации. */
  reason?: FailureReason
  /**
   * Производный машиночитаемый признак: имеет ли смысл повторить ЭТОТ ЖЕ
   * запрос позже. true — транзиентная помеха (лимит/таймаут/нет свободного
   * эндпоинта/перезапуск хаба): подожди и повтори. false — повтор тем же
   * запросом бесполезен (контекст не влез, верификация/бюджет, отмена, нет
   * провайдера по конфигу). Избавляет каждого клиента от реконструкции
   * ретрая по строковому reason. Отсутствует у ещё не завершённых и у done.
   */
  retryable?: boolean
  /** Сжатый лог последней попытки (для провала). */
  lastAttemptLog?: string
  /**
   * ДЕ25: построчный отчёт о правках файлов. Прикладывается при ЛЮБОМ
   * завершении, включая полный успех: правки были, и заказчик обязан их видеть,
   * иначе они остаются незамеченными.
   */
  fileEdits?: FileEditReport[]
  /** ДЕ25: как откатить правки задачи по требованию (пока она жива в пуле). */
  rollback?: RollbackHint
}

/** Полное серверное состояние задачи (для пула, персистентности и UI). */
export interface DelegateTask {
  id: string
  status: TaskStatus
  request: DelegateRequest
  provider: string | null
  /** id пула ротации, к которому привязана задача (§5). null = легаси-путь без пула. */
  poolId: string | null
  /** Выбранная ротацией модель провайдера (для статистики пар). */
  model: string | null
  /** id ключа пула, которым выполнялась задача. */
  keyId: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  /** Текущий номер попытки (0 — первая). */
  attempt: number
  iterations: number
  workerTokensIn: number
  workerTokensOut: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  reasoningTokens?: number
  cacheSavings?: number
  workerCost?: number
  /** Суммарное время генерации LLM (мс), без времени вызова инструментов — для tokens/sec. */
  workerGenMs: number
  /** Средний TTFT (time to first token) по вызовам задачи, мс. 0 — стрим не измерялся. */
  workerTtftMs: number
  free: boolean
  steps: StepResult[]
  summary: string
  artifacts: Record<string, string>
  reason?: FailureReason
  visionDowngraded: boolean
  /**
   * Роутер: задача исполняется моделью-оркестратором из пула ROUTER, которая
   * раздаёт подзадачи воркерам. false — прямой путь на пуле воркеров.
   * Внутреннее поле: в ответ заказчику не попадает (формат ответа неизменен).
   */
  routed?: boolean
  /**
   * c14 (аудит c13, дефект 1): контекст проекта заказчика (projectDir/
   * allowedServers + caller:'worker'), снятый с AsyncLocalStorage в момент
   * постановки задачи. Планировщик раздаёт задачи из таймеров и чужих
   * microtask-цепочек: без явного захвата воркер то наследовал стор чата
   * (сырые неочищенные результаты), то терял каталог проекта целиком.
   * undefined — задача поставлена внешним клиентом без контекста.
   */
  panelContext?: { projectDir?: string; allowedServers?: string[]; caller: "worker"; dedupScope: string; permissions?: import("../pipeline/permissions").PermissionRules; hooks?: import("../pipeline/hooks").ProjectHooks }
  /**
   * Роутер: сколько раз оркестратор ВЫЗВАЛ инструмент call_worker. По этому
   * числу считается бюджет `maxWorkerCalls`.
   */
  workerCalls?: number
  /**
   * Роутер: сколько подзадач роздано всего. Отличается от `workerCalls`, потому
   * что один вызов инструмента может нести сразу несколько подзадач — именно это
   * число показывает, сколько воркеров реально работало.
   */
  workerSubtasks?: number
  /**
   * Роутер: оркестратор сейчас ЖДЁТ ответа воркеров и сам к провайдеру не
   * обращается. Такая задача не занимает слот `maxPoolConcurrency`, иначе
   * возникает дедлок: роутеры заняли все слоты и ждут подзадачи, которые
   * планировщик не может запустить, потому что свободных слотов нет.
   */
  awaitingWorkers?: boolean
  /**
   * Роутер: id задачи-оркестратора, поставившей эту подзадачу. Позволяет отличить
   * подзадачу воркера от прямого обращения заказчика в дашборде и журнале.
   */
  parentTaskId?: string
  /**
   * Роутер: причина отката на прямой пул воркеров, когда ROUTER включён, но
   * ни один его эндпоинт не прошёл гейты (нет живого ключа/квота/breaker).
   * Видно в дашборде и /api/delegate/tasks, заказчику не отдаётся.
   */
  routerDowngradeReason?: string
  /** Усечённый лог диалога воркера последней попытки. */
  log: WorkerLogEntry[]
  /**
   * ДЕ25: журнал правок файлов (какой инструмент, какой путь, снят ли baseline).
   * Едет в JSON пула — переживает рестарт хаба, потому что откат по команде
   * возможен всё время, пока задача видна в пуле. Сами baseline-байты в JSON НЕ
   * попадают: они лежат в `.mcp-hub-cache/snapshots/<taskId>/`.
   */
  fileJournal?: FileEditEntry[]
  /** Сумма символов результатов инструментов воркера после чистки (для savedTokens). */
  toolResultChars: number
  /** Токены результатов инструментов по оценщику с учётом алфавита (символы для кириллицы/CJK дают неверные токены). */
  toolResultTokens?: number
  /** true — sync-задача (приоритет в очереди выше async). */
  sync: boolean
  /**
   * Н4: момент (epoch ms), раньше которого задачу НЕ запускать — она отложена
   * лестницей деградации, потому что все эндпоинты под удержанием и ждут
   * ближайшего освобождения лимита. Планировщик пропускает такую задачу, пока
   * `Date.now() < scheduledAt`. undefined/0 — задача готова к запуску сразу.
   */
  scheduledAt?: number
  /** Флаг запроса отмены; воркер проверяет его между итерациями (§9). */
  cancelRequested?: boolean
  /** Явно запрошенный оркестратором провайдер (фактический выбор — при старте, §B.2.6). */
  requestedProvider?: string | null
  /**
   * Д38: суммарное время, проведённое задачей в ожидании освобождения лимита
   * (лестница Н4, событие `hold_wait`). Против него работает дедлайн
   * `DEFAULT_MAX_HOLD_WAIT_TOTAL_MS`: порог пула ограничивает один шаг, а эта
   * сумма — всю задачу, иначе шаги копятся без предела.
   */
  holdWaitedMs?: number
  /** Провайдеры, исключённые из выбора (после 5xx-смены/переназначения, §A.2.1/§B.2.2). */
  excludedProviders?: string[]
  /** Эффективный бюджет с учётом расширений freeTokens (§C.2.1). */
  effectiveBudget?: EffectiveBudget
  /** Разложение savedTokens: символы результатов − символы ответа (§E.2). */
  savedBreakdown?: { toolResultChars: number; responseChars: number; savedTokens: number }
  /**
   * К3: размер ЖИВОЙ истории диалога в символах, синхронизируемый с сессией
   * при каждой ротации/паузе. Источник оценки `neededPromptTokens` для
   * `fits()`: старая формула считала только исходный запрос и занижала оценку
   * на всю несинхронизированную историю, из-за чего ротатор пропускал
   * эндпоинт с маленьким окном, а реальный запрос ловил 400.
   */
  historyChars?: number
  /** Токены живой истории: точнее historyChars, учитывает алфавит. */
  historyTokens?: number
  /**
   * К1: метрики деградации контекста последней сессии. Без них тихая потеря
   * качества после сжатия невидима; они же — критерий приёмки настройки порогов.
   */
  contextMetrics?: {
    compressions: number
    hardThresholdHits: number
    summaryValidationFailures: number
    repeatToolCallAfterCompact: number
    recallCount: number
    internalCalls: number
    toolResultsTruncated: number
    /** Средняя степень сжатия по прогонам лестницы (after/before). */
    avgCompressionRatio: number
  }
  /** Сколько brute-попыток стартовало (§C.2.3). */
  bruteAttempts?: number
  /** Номер победившей brute-попытки (1-based). */
  bruteWinner?: number
  /** brute запрошен, но провайдер не freeTokens — проигнорирован. */
  bruteIgnored?: boolean
}

// ---------------------------------------------------------------------------
// Журнал свитчей эндпоинтов + временной ряд TPS (§3.3/§6.3) — вкладка Статистика
// ---------------------------------------------------------------------------

/**
 * Причина смены эндпоинта (машиночитаемая). Используется для окраски/фильтра
 * журнала свитчей в UI.
 *  - initial          — первичный выбор эндпоинта задачи планировщиком/пулом;
 *  - rate-limit       — ротация пары после 429 (rate limit);
 *  - quota            — пойман квотный (дневной/недельный) лимит: эндпоинт
 *                       удерживается до сброса окна квоты (§квоты);
 *  - slowdown         — «мягкий» лимит: скорость эндпоинта резко упала,
 *                       трафик уводится на быстрые эндпоинты (§квоты);
 *  - rate             — минутный лимит (rpm/tpm): короткое удержание ключа
 *                       (секунды), трафик уходит на другой ключ пары (§3 TZ-quota-profiles);
 *  - failover-5xx     — смена провайдера после исчерпания повторов на 5xx/сети;
 *  - reassign         — переназначение (disable/delete провайдера, breaker);
 *  - sticky-break     — sticky-эндпоинт стал непригоден (breaker/выбыл из пула);
 *  - context-overflow — прежний эндпоинт не вмещает контекст задачи (§4);
 *  - explore          — плановая перепроверка альтернатив (explore-доля adaptive-speed);
 *  - speed            — score-ранжирование выбрало более быстрый эндпоинт (§1.6);
 *  - model-switch     — середина задачи сменила МОДЕЛЬ (не только ключ) (§3.3):
 *                       событие для отладки деградаций качества; исходная
 *                       причина смены сохраняется в поле `cause`.
 */
export type SwitchReason =
  | "initial"
  | "rate-limit"
  | "quota"
  | "slowdown"
  | "rate"
  | "failover-5xx"
  | "preflight-failed"
  | "reassign"
  | "sticky-break"
  | "context-overflow"
  | "explore"
  | "speed"
  | "model-switch"

/** Одна запись журнала свитчей: с какого эндпоинта на какой и почему (§3.3). */
export interface SwitchEntry {
  at: number
  taskId: string
  poolId: string | null
  reason: SwitchReason
  /**
   * Для reason "model-switch" — исходная (вынудившая) причина смены модели:
   * rate-limit / context-overflow / sticky-break / explore / speed / …
   */
  cause?: SwitchReason
  /** Человекочитаемое пояснение (без секретов). */
  detail: string
  /** Прежний эндпоинт (null для initial). */
  from: EndpointRef | null
  /** Новый эндпоинт. */
  to: EndpointRef
}

/** Точка временного ряда скорости генерации (TPS) конкретного эндпоинта (§6.3). */
export interface TpsSample {
  at: number
  providerId: string
  model: string
  keyId: string
  /** Мгновенная скорость генерации этой задачи (токены/сек). */
  tps: number
  /** TTFT задачи (мс), если измерялся стримом. 0 — не измерялся. */
  ttftMs: number
}

/** Ответ /api/delegate/stats: журнал свитчей + ряд TPS (§3.3/§6.3). */
export interface DelegateStatsPublic {
  switches: SwitchEntry[]
  tps: TpsSample[]
}
