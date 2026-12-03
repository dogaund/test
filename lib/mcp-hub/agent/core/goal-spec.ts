/**
 * ТЗ V39-01 (P0): цель задачи определяется ОДИН раз — по первому настоящему
 * сообщению пользователя — и сохраняется в чате (`AgentChat.goal`).
 *
 * Раньше вид цели выводился постфактум из уже выполненных действий
 * (classifyGoalKind по записям окна): задача «измени значение в файле», на
 * которой модель сделала только чтение, превращалась в «ответ/анализ» и
 * принималась. Теперь вид цели — свойство ЗАПРОСА, а не исполнения:
 *  - не меняется от `yes`, авто-пинка, смены пула или отсутствия записи;
 *  - запрошенный *пример* кода остаётся ответом и запись не инициирует;
 *  - при значимой неопределённости `confidence = "uncertain"` — решение по
 *    такой цели никогда не бывает `verified` (см. goal-decision.ts).
 *
 * Модуль чистый: без ФС и состояния, тестируется таблицей.
 */

export type GoalKind = "answer" | "read-only" | "code-change" | "web-change"

/** Виды обязательных проверок, которые можно потребовать в запросе. */
export type CheckKind = "test" | "lint" | "typecheck" | "build"

export type GoalConfidence = "explicit" | "inferred" | "uncertain"

export interface GoalSpec {
  /** Стабильный идентификатор цели (на одно настоящее сообщение пользователя). */
  goalId: string
  kind: GoalKind
  projectId: string
  /** `at` сообщения пользователя, из которого выведена цель (ключ идемпотентности). */
  sourceMessageAt: number
  confidence: GoalConfidence
  /** Критерии приёмки, которые обязана подтвердить GoalDecision. */
  criteria: Array<"answer" | "effect" | "checks" | "web">
  /** Проверки, которые пользователь явно потребовал (прогнать тесты/линт…). */
  requiredChecks: CheckKind[]
  /** Пути/имена файлов, упомянутые в запросе (для отсечения unrelated-диффа). */
  targets: string[]
  /** Пользователь явно потребовал проверку в браузере — без браузера это blocked. */
  webRequired: boolean
  /** Пользователь просил именно пример/образец кода — ответ, не правка. */
  exampleOnly: boolean
  createdAt: number
}

const PATH_TOKEN_RE = /(?:^|[\s"'`(«])((?:[\w.-]+[\\/])*[\w-]+\.(?:tsx?|jsx?|mjs|cjs|mts|cts|py|go|rs|java|kt|cs|cpp|cc|c|h|hpp|json|ya?ml|toml|ini|md|html?|css|scss|sass|less|vue|svelte|sh|ps1|sql|env|txt|xml))(?=$|[\s"'`),.:;!?»])/gi
const WEB_PATH_RE = /\.(?:html?|css|scss|sass|less|vue|svelte|jsx|tsx)$/i

/** Сильные глаголы изменения (RU-основы и EN). */
const CHANGE_VERB_RE = /(?:^|[^а-яёa-z])(?:измени|изменить|поменя|замени|заменить|исправ|почин|поправ|добав|удали|удалить|убери|убрать|перепиш|переимен|реализ|внедр|созда[йтв]|создать|запиш|записать|обнов|отрефактор|рефактор|допиш|встав|настро|сверста|подключ|перенес|вынес|выстав|установи\s+значени|выполни\s+тз|доработ|переделай|почисти|отключи|включи)|\b(?:change|replace|fix|add|remove|delete|rename|implement|create|update|refactor|modify|edit|bump|patch|migrate|rewrite|set\s+the)\b/i
/** Слабые глаголы («сделай», «напиши») — изменение только при явном объекте. */
const WEAK_VERB_RE = /(?:^|[^а-яёa-z])(?:сделай|сделать|напиши|написать|собери|построй)|\b(?:make|write|build)\b/i
/** Объект изменения в проекте. */
const CHANGE_OBJECT_RE = /(?:файл|функци|метод|класс|компонент|модул|код(?:[еау]|ом)?(?![а-яё])|строк|значени|конфиг|параметр|тест|стил|страниц|кнопк|вёрстк|верстк|эндпоинт|маршрут|роут|readme|скрипт|схем|миграц|переменн|констант|документаци|док(?:у|и|а|ой)(?![а-яё]))|\b(?:file|function|method|class|component|module|code|line|value|config|setting|test|style|page|button|endpoint|route|readme|script|schema|migration|variable|constant)s?\b/i
const WEB_HINT_RE = /(?:страниц|вёрстк|верстк|кнопк|интерфейс|браузер|стил[ьия]|лендинг|сайт|фронт)|\b(?:html|css|ui|page|layout|frontend|browser|button|landing|website)\b/i
const READ_VERB_RE = /(?:^|[^а-яёa-z])(?:прочитай|прочти|покажи|найди|объясни|опиши|проанализируй|разбери|посмотри|оцени|сравни|расскажи|что\s+делает|почему|где\s+|зачем|как\s+работает|проверь(?!\s+и\s+(?:исправ|почин|поправ)))|\b(?:review|explain|show|find|analy[sz]e|describe|read|look\s+at|what\s+does|why|where|how\s+does|audit|inspect)\b/i
/** Запрошен пример/образец: ответ, а не правка проекта. */
const EXAMPLE_RE = /(?:пример|образец|сниппет|набросок|как\s+(?:написать|сделать|реализовать|правильно))|\b(?:example|sample|snippet|how\s+(?:to|do\s+i|would\s+i|should\s+i))\b/i
/** Явная привязка к проекту/файлу отменяет «только пример». */
const IN_PROJECT_RE = /(?:в\s+(?:файл|проект|коде\s+проекта|репозитори)|прямо\s+в\s+код|примени)|\b(?:in\s+(?:the\s+)?(?:file|project|repo|codebase)|apply\s+it)\b/i
const BROWSER_REQUIRED_RE = /(?:проверь|убедись|протестируй|посмотри)[^.\n]{0,40}(?:в\s+браузере|скриншот|визуально)|\b(?:verify|check|test)\b[^.\n]{0,40}\b(?:in\s+(?:the\s+)?browser|screenshot|visually)\b/i

const CHECK_REQUEST_RES: Array<[CheckKind, RegExp]> = [
  ["test", /(?:(?:прогон|запуст|выполн|проход|прош[её]л|зелён|зелен|не\s+ломал)[^.\n]{0,30}тест|тест[^.\n]{0,30}(?:проход|зелён|зелен|прогон|запуст)|(?:pnpm|npm|yarn)\s+(?:run\s+)?test\b|\bvitest\b|\bpytest\b|\b(?:run|pass(?:ing)?)\b[^.\n]{0,20}\btests?\b|\btests?\b[^.\n]{0,20}\bpass)/i],
  ["lint", /(?:линт|\blint\b|eslint)/i],
  ["typecheck", /(?:типизаци|проверк[аиу]\s+тип|typecheck|\btsc\b|type[-\s]?check)/i],
  ["build", /(?:(?:прогон|запуст|проход|собер)[^.\n]{0,20}(?:сборк|build)|\b(?:pnpm|npm|yarn)\s+(?:run\s+)?build\b|\bbuild\s+(?:must|should)\s+pass)/i],
]

function extractPathTargets(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.matchAll(PATH_TOKEN_RE)) {
    const token = m[1]?.trim()
    if (token && !/^\d+(?:\.\d+)+$/.test(token)) out.add(token.replace(/\\/g, "/"))
  }
  return [...out].slice(0, 20)
}

function goalIdFor(projectId: string, at: number, text: string): string {
  // FNV-1a по тексту + момент сообщения: стабильно для одного сообщения,
  // без зависимости от crypto (модуль чистый).
  let h = 0x811c9dc5
  const src = `${projectId}\u0000${at}\u0000${text}`
  for (let i = 0; i < src.length; i++) { h ^= src.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return `goal_${at.toString(36)}_${h.toString(16).padStart(8, "0")}`
}

export interface DeriveGoalInput {
  text: string
  projectId: string
  /** `at` сообщения пользователя. */
  at: number
  /** Задача только на чтение (ось доступа политики: план). */
  readOnlyTask?: boolean
  /** Явное намерение из UI/API — приоритет над эвристикой. */
  explicitKind?: GoalKind
  now?: number
}

/** Вывод GoalSpec из запроса пользователя (детерминированно). */
export function deriveGoalSpec(input: DeriveGoalInput): GoalSpec {
  const text = input.text ?? ""
  const targets = extractPathTargets(text)
  const requiredChecks = CHECK_REQUEST_RES.filter(([, re]) => re.test(text)).map(([kind]) => kind)
  const webRequired = BROWSER_REQUIRED_RE.test(text)
  const strongChange = CHANGE_VERB_RE.test(text)
  const weakChange = WEAK_VERB_RE.test(text)
  const hasObject = CHANGE_OBJECT_RE.test(text) || targets.length > 0
  const exampleOnly = EXAMPLE_RE.test(text) && !IN_PROJECT_RE.test(text) && targets.length === 0
  const webHint = WEB_HINT_RE.test(text) || targets.some(t => WEB_PATH_RE.test(t))
  const readOnly = READ_VERB_RE.test(text)

  let kind: GoalKind
  let confidence: GoalConfidence
  if (input.explicitKind) {
    kind = input.explicitKind
    confidence = "explicit"
  } else if (input.readOnlyTask) {
    // Режим плана запись запрещает — цель только чтение (явный режим задачи).
    kind = "read-only"
    confidence = "explicit"
  } else if (exampleOnly) {
    kind = "answer"
    confidence = "inferred"
  } else if (strongChange && hasObject) {
    kind = webHint ? "web-change" : "code-change"
    confidence = "inferred"
  } else if (weakChange && hasObject) {
    kind = webHint ? "web-change" : "code-change"
    confidence = "inferred"
  } else if (strongChange) {
    // Изменение без объекта («исправь», «добавь логирование») — правка,
    // но границы неясны: verified недоступен до уточнения.
    kind = webHint ? "web-change" : "code-change"
    confidence = "uncertain"
  } else if (readOnly) {
    kind = "read-only"
    confidence = "inferred"
  } else if (/[?？]\s*$/.test(text.trim())) {
    kind = "answer"
    confidence = "inferred"
  } else {
    // «сделай работу», «сделай игру» — намерение не определено.
    kind = "answer"
    confidence = "uncertain"
  }
  if (webRequired && kind === "code-change") kind = "web-change"

  const criteria: GoalSpec["criteria"] = ["answer"]
  if (kind === "code-change" || kind === "web-change") criteria.push("effect")
  if (requiredChecks.length) criteria.push("checks")
  if (kind === "web-change") criteria.push("web")

  return {
    goalId: goalIdFor(input.projectId, input.at, text),
    kind,
    projectId: input.projectId,
    sourceMessageAt: input.at,
    confidence,
    criteria,
    requiredChecks,
    targets,
    webRequired,
    exampleOnly,
    createdAt: input.now ?? Date.now(),
  }
}
