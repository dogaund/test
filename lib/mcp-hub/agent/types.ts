import type { TurnTokenUsage } from "./turn-usage"
/**
 * Coding Agent: типы данных проектов, чатов и сообщений.
 *
 * Агент — это слой СЕССИЙ поверх той же инфраструктуры, что и делегат
 * (llm-client, DelegateHost, пулы). Ключевое отличие от делегата: делегат
 * одноразов (одна task — один результат), агент ведёт multi-turn диалог с
 * историей, которая переживает перезапуск. Поэтому история — первоклассная
 * сущность со своим хранилищем, а не поле в task-записи.
 */

/** Режим подтверждения опасных действий (решение заказчика: три режима). */
export type ConfirmMode = "all" | "dangerous" | "auto"

/**
 * Через какой пул ходит агент: worker — прямой эндпоинт, router — оркестратор,
 * supervisor — работу ведёт воркер, а модель из пула ROUTER надзирает за ним
 * на контрольных точках (закрытие задачи, финальный ответ): вето с претензией
 * возвращает работу воркеру, два вето подряд — надзиратель перехватывает ход.
 */
export type PoolMode = "worker" | "router" | "supervisor"

export interface AgentProjectSettings {
  poolMode: PoolMode
  confirmMode: ConfirmMode
  /**
   * Whitelist серверов хаба, чьи инструменты видит агент.
   * Пустой массив = все включённые серверы (по умолчанию).
   */
  toolServers: string[]
  /** Старое дополнение к промпту. Существующие проекты продолжают его применять. */
  systemPrompt?: string | null
  /** Полный текст вместо общего; null/отсутствие = наследование общей настройки. */
  systemPromptOverride?: string | null
  /** Максимум итераций цикла на один ход. */
  maxIterations?: number
  /** Бюджет входных токенов на ход (ТЗ 1.4). Пусто — значение по умолчанию режима.
   *  ТЗ V39-06: явно заданное значение — ЖЁСТКИЙ входной защитный бюджет ЦЕЛИ
   *  (действует на все ходы одной цели: автопродолжения, повторы, смену аренды;
   *  main + служебные + дочерние запросы). */
  turnInputBudget?: number | null
  /** ТЗ V39-06: денежный лимит цели ($). Пусто — без денежного лимита.
   *  При заданном лимите аренда с неизвестным тарифом не допускается. */
  goalCostLimit?: number | null
  /**
   * Стартовый адрес встроенного браузера (сплит справа от чата). Обычно
   * dev-сервер проекта. Пусто — панель открывается с пустой адресной строкой.
   */
  browserUrl?: string
  /**
   * ТЗ-c22 (E-01a): read-only субагент delegate_explore доступен и в режимах
   * worker/supervisor как изолятор контекста (при условии, что в пуле worker
   * есть модель с поддержкой инструментов). false — прячет разведчика из
   * набора хода; отсутствует/undefined = true (по умолчанию включено).
   * Пишущий hub__delegate в этих режимах скрыт всегда.
   */
  exploreSubagentInWorker?: boolean
  /**
   * ARCH7 §2.6 (этап 7.2): правила доступа проекта — deny → ask → allow,
   * синтаксис `tool` или `tool(шаблон)` (например `bash(git push *)`,
   * `fs__write_file(.env)`). Запрет голым именем убирает инструмент из схем
   * хода; ask — подтверждение человеком (у воркера — отказ, режим dontAsk);
   * allow — без подтверждения (жёсткий запрет и deny им не снимаются).
   */
  permissions?: import("../pipeline/permissions").PermissionRules
  /**
   * ARCH7 §2.6 (этап 7.6): хуки проекта по образцу Claude Code —
   * PreToolUse / PostToolUse / PostToolBatch / SessionStart (matcher "compact").
   * Выполняются стадиями конвейера одинаково для чата, воркера и внешнего клиента.
   */
  hooks?: import("../pipeline/hooks-format").ProjectHooks
  /**
   * S21, Д16 (ТЗ §2.16): переопределение экспериментальных методик экономии
   * на уровне ПРОЕКТА (приоритет проект → env → пользователь). Нужно живому
   * A/B: рука B передаётся хабу через PATCH /api/agent/projects/:id, а не
   * через env клиента, который процесс хаба не видит (дефект s20: 11 из 13
   * строк были A/A). exclusive: true — ТОЛЬКО этот список (рука A замера).
   */
  experiments?: { list: string[]; exclusive: boolean }
}

export interface AgentProject {
  id: string
  name: string
  /** Абсолютный путь к папке проекта. */
  dir: string
  createdAt: number
  /**
   * Папка уже была в allowedDirectories ДО создания проекта. При удалении
   * такого проекта директорию из списка НЕ убираем: не мы её туда положили —
   * не нам и забирать (заказчик мог давать доступ другим инструментам).
   */
  dirWasPreexisting: boolean
  settings: AgentProjectSettings
}

/** Запись одного tool-вызова внутри хода ассистента. */
export interface ToolCallRecord {
  detailsUrl?: string
  callId: string
  name: string
  /** Аргументы как их отдала модель (JSON-строка не парсится повторно). */
  args: string
  /** Исходный результат; старые записи могут содержать только усечённую версию. */
  result: string
  /** Если результат усечён — id артефакта хаба для перечитывания. */
  artifactId?: string
  isError: boolean
  durationMs: number
  /** Дифф файла, если инструмент менял файлы (из baseline-механизма хоста). */
  fileDiff?: string
  /**
   * Результат содержит описание изображения, сделанное ЧУЖОЙ vision-моделью
   * (провайдер/модель): рабочая модель хода была без зрения, распознавание
   * делегировано пулу. Для отладки и честной истории.
   */
  visionModel?: string
  /**
   * Изображения из результата инструмента (скриншоты) — для показа в чате.
   * Хранятся только компактные (лимит на размер и число), чтобы JSON чата
   * не разбухал. data — base64 без префикса data-URI.
   */
  images?: Array<{ mimeType: string; data: string; url?: string }>
  /**
   * Как изображение попало в модель: "self" — рабочая модель полноценно
   * видит картинки и получила их напрямую; "delegated" — распознано
   * vision-пулом (модель в visionModel); "dropped" — не удалось ни то,
   * ни другое (описание-заглушка в результате).
   */
  visionPath?: "self" | "delegated" | "dropped"
  /**
   * Момент завершения вызова (epoch ms). Нужен ленте для восстановления
   * ХРОНОЛОГИИ хода: заметки (system-note) пишутся отдельными сообщениями в
   * момент события, а сообщение ассистента со всеми вызовами — в конце хода,
   * из-за чего без таймстампов заметки всплывали выше инструментов, которым
   * реально следовали (наблюдалось 13.08.2026: «скриншот распознан…» стояла
   * над cdt__take_screenshot). Отсутствует у старых записей — те рендерятся
   * до заметок, как раньше.
   */
  at?: number
  /** ТЗ V39-01: квитанции наблюдаемого эффекта записи (хэши до/после на диске). */
  effects?: import("./core/effect-receipts").EffectReceipt[]
  /** ТЗ V39-02: структурированные исходы процессов вызова (до дайджеста/обрезки). */
  processes?: import("../process-outcome").ProcessOutcome[]
}

/**
 * Вложение сообщения после распознавания на сервере. `kind` — это способ
 * доставки модели, а не «тип файла»: PDF с текстовым слоем становится "text",
 * PDF-скан — набором "image" по странице.
 */
export interface AgentAttachment {
  /** Original upload, retained separately from extracted text/rendered pages. */
  originalName?: string
  originalBytes?: number
  /** Имя файла на диске в uploads/<chatId>/ (рандомизировано). */
  name: string
  /** Исходное имя — для UI и для заголовка блока в промпте. */
  displayName: string
  kind: "image" | "text"
  mime: string
  bytes: number
  /** Токены извлечённого текста по оценщику с учётом алфавита (для kind: "text"). Байты дают неверную оценку для кириллицы, CJK и JSON. */
  tokens?: number
  /** Была конвертация — модель должна знать, что видит не исходник. */
  origin?: "cp1251" | "pdf-text" | "pdf-page"
  /** Номер страницы для origin: "pdf-page". */
  page?: number
  /** Всего страниц в исходном PDF. */
  pages?: number
  /** Пометка о неполноте (например, отрисованы не все страницы скана). */
  truncatedNote?: string
}

export type AgentMessage = (
  | {
      role: "user"
      text: string
      /**
       * c16 (аудит c15, P0-2): сообщение написано САМИМ хабом — авто-пинок
       * «Добиваться окончания» (PERSIST_KICK). НЕ считается исходным заданием
       * пользователя: loop()/currentContextState()/protectedContext() ищут
       * цель, пропуская такие сообщения, иначе текст пинка затирает настоящее
       * ТЗ у надзирателя, <state> и компактора.
       */
      autoKick?: boolean
      /**
       * @deprecated Только для чтения чатов, записанных до появления
       * attachments. Новый код пишет attachments; при сборке промпта старое
       * поле поднимается до вложений функцией normalizeAttachments.
       */
      images?: string[]
      attachments?: AgentAttachment[]
      /** ТЗ V39-01: явное намерение (режим задачи) из UI/API. */
      goalKind?: import("./core/goal-spec").GoalKind
      at: number
    }
  | {
      role: "assistant"
      text: string
      /** Содержимое thinking-блоков (<think>…</think> и нативные). */
      thinking?: string
      toolCalls?: ToolCallRecord[]
      /** Provider-visible turn, preserving batch boundaries, call IDs and text order. Legacy chats use toolCalls. */
      protocolMessages?: import('../delegate/llm-client').ChatMessage[]
      /** Ход оборван кнопкой «Остановить» — текст частичный. */
      stopped?: boolean
      /** Модель из пула, давшая финальный ответ (показывается мелко над пузырём). */
      model?: string
      /** Полное время хода от отправки сообщения до финала (мс). */
      tokenUsage?: TurnTokenUsage
      turnDurationMs?: number
      /** Причина конца хода (ТЗ этап C, п.5). */
      endReason?: import('./turn-budget').TurnEndReason
      at: number
    }
  | {
      /** Финал хода в режиме плана: текст плана, ждёт «Выполнить». */
      role: "plan"
      tokenUsage?: TurnTokenUsage
      text: string
      at: number
    }
  | {
      /** Запрос подтверждения опасного инструмента (ход приостановлен). */
      role: "confirm-request"
      callId: string
      toolName: string
      args: string
      /** Дифф-превью для файловых операций, если удалось построить. */
      diffPreview?: string
      at: number
    }
  | {
      role: "confirm-answer"
      callId: string
      approved: boolean
      /** «Разрешить все такие в этом чате». */
      alwaysAllow?: boolean
      at: number
    }
  | {
      /**
       * Вопрос агента пользователю через инструмент ask_user (ход
       * приостановлен до ответа — та же механика, что confirm-request).
       */
      role: "question-request"
      callId: string
      question: string
      /** Предложенные варианты ответа; пользователь может написать и свой. */
      options: string[]
      at: number
    }
  | {
      role: "question-answer"
      callId: string
      answer: string
      /** Ответ дан автоматически режимом «Добиваться окончания». */
      auto?: boolean
      at: number
    }
  | {
      /** Служебная заметка: смена пула, откат файла, обрыв и т.п. */
      role: "system-note"
      text: string
      at: number
    }
) & { id?: string; legacySourceOrigin?: string }

/** Статус текущего хода чата (для списка чатов и восстановления UI). */
export type ChatRunStatus = "idle" | "running" | "awaiting-confirm"

/** Пункт живого списка задач хода (панель «Задача N из M»). */
export interface AgentTask {
  text: string
  /**
   * «stalled» — шаг остался незакрытым к концу хода: модель выдала финальный
   * ответ (или ход упал), не вызвав tasks__advance. Без этого статуса шаг
   * навсегда висел бы «в работе» и крутил спиннер в панели и в сайдбаре.
   */
  status: "todo" | "in-progress" | "done" | "stalled"
  /** Момент взятия в работу — для живого таймера активного шага. */
  startedAt?: number
  /** Итоговое время шага (мс), проставляется при завершении. */
  durationMs?: number
  /** Почему шаг брошен: короткая причина для панели (только у «stalled»). */
  stalledReason?: string
}

export type MessageDeleteMode = "current" | "following" | "previous"

export interface AgentChat {
  tokenUsage?: TurnTokenUsage
  /** Persistent server-issued identities of data excluded from model requests. */
  requestExclusions?: string[]
  tokenEconomy?: boolean
  /** Stable content hashes; all blocks of a pinned source are protected. */
  economyPins?: string[]
  requestIds?: string[]
  id: string
  projectId: string
  /** Автогенерация из первого сообщения пользователя. */
  title: string
  createdAt: number
  updatedAt: number
  messages: AgentMessage[]
  /** Режим плана включён для следующего хода. */
  planMode?: boolean
  /**
   * Режим «Добиваться окончания»: после финального ответа модели цикл сам
   * переспрашивает «всё ли сделано» (до лимита проверок), а на вопросы
   * ask_user отвечает автоматически «Реши сама, как лучше».
   */
  persistMode?: boolean
  /** ТЗ V39-06: журнал расходов текущей цели (не сбрасывается новым ходом той же цели). */
  usageLedger?: import("./core/usage-ledger").UsageLedgerState
  /** ARCH6 §3.1: ЕДИНСТВЕННОЕ состояние цели (spec, решение, фаза автопродолжения,
   *  решение пользователя, claim). Легаси-поля ≤ v41 сворачиваются при чтении
   *  (core/goal/migrate.ts); производные — только core/goal/derive.ts. */
  goal?: import("./core/goal/record").GoalRecord
  /**
   * Сколько авто-пинков сделано с последнего сообщения пользователя.
   * Предохранитель от вечного цикла «пинок → отписка без yes → пинок…».
   */
  turnCheckpoint?: { runId: string; records: ToolCallRecord[]; text: string; tokenUsage?: TurnTokenUsage }
  /** Инструменты, разрешённые навсегда в этом чате («разрешить все такие»). */
  alwaysAllowedTools?: string[]
  /** Живой список задач: агент ведёт его инструментами tasks__set / tasks__advance. */
  tasks?: AgentTask[]
  /**
   * ТЗ-c22 (E-04): маркер границы фазы от инструмента phase_checkpoint —
   * авто-триггер следующего хода применит пересборку контекста в State Card
   * + Edit Ledger (гейты окупаемости обязательны), затем сбросит маркер.
   */
  phaseCheckpoint?: { summary?: string; nextPhaseGoal?: string; at: number }
  /**
   * Пин модели из селектора composer: «providerId/modelId». Отсутствие поля —
   * режим auto, пул сам выбирает эндпоинт на каждый запрос.
   */
  model?: string
  /** Override for the explicitly pinned model; absent = inherit pool defaults. */
  reasoningEffort?: string | number
  runStatus?: ChatRunStatus
  /** Идентификатор активного хода для восстановления журнала инструментов. */
  activeRunId?: string
  /**
   * Последний адрес встроенного браузера в этом чате. Хранится на сервере
   * (а не в localStorage), чтобы переживать перезагрузки и работать в
   * окружениях с изолированным/эфемерным хранилищем (iframe превью).
   */
  browserUrl?: string
}

/** Компактная строка чата для списков (без сообщений). */
export interface AgentChatSummary {
  id: string
  projectId: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
  runStatus: ChatRunStatus
}

/**
 * Живой прогресс одного чата для индикаторов сайдбара.
 *
 * Отдельно от AgentChatSummary: сводка описывает чат «как он лежит на диске»,
 * а активность сверяется с реестром идущих ходов — файл может утверждать
 * «running» после падения процесса, хотя цикла в памяти уже нет.
 */
export interface AgentChatActivity {
  chatId: string
  projectId: string
  runStatus: ChatRunStatus
  /** Выполнено шагов из списка задач хода. */
  tasksDone: number
  /** Всего шагов; 0 — агент не заводил список задач. */
  tasksTotal: number
  /** Формулировка шага в работе, если есть. */
  currentTask?: string
  /** Момент взятия текущего шага в работу — для живого таймера. */
  currentTaskStartedAt?: number
}

/** Агрегат по проекту: сколько его чатов сейчас в работе. */
export interface AgentProjectActivity {
  running: number
  awaitingConfirm: number
}

/** Ответ /api/agent/activity: индикаторы для папок проектов и строк чатов. */
export interface AgentActivitySnapshot {
  projects: Record<string, AgentProjectActivity>
  chats: Record<string, AgentChatActivity>
}
