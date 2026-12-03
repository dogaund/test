/**
 * Определения meta-инструментов делегирования и парсеры их аргументов (§5.1).
 *
 * hub__delegate — поставить подзадачу слабому воркеру (sync или async).
 * hub__task_status — опросить статус async-задачи по task_id.
 *
 * Имена без hub__-префикса: префикс навешивает хаб при публикации (как для
 * grep_files/read_result). Здесь — «голые» имена и разбор входа в DelegateRequest.
 */

import type { ExposedTool } from "../meta-tools"
import type { DelegateBudget, DelegateRequest, DelegateStep, StepVerify, VerifyType } from "./types"
import path from "node:path"

/** Голые имена delegate-инструментов (хаб добавит префикс hub__). */
export const DELEGATE_TOOL_NAMES = new Set(["delegate", "task_status", "delegate_explore"])

/**
 * S5 (полная версия): read-only пресет инструментов разведки для delegate_explore.
 *
 * Гарантия «только чтение» держится на трёх рубежах: (1) этот пресет жёстко
 * зашит — параметры tools/steps у инструмента отсутствуют, модель не может
 * подсунуть свой whitelist; (2) имена вне пресета отбрасываются при резолве
 * (resolveToolDefs пропускает неизвестное); (3) filterWriteToolsForWorker
 * воркера отсеивает пишущие/исполняющие инструменты, даже если имя попало бы
 * в пресет по ошибке. Каждое имя пресета проверяется тестом на classifyWriteCall
 * === null — дрейф реестра ловится в CI.
 *
 * Префиксы серверов — по каноническим алиасам (fs ↔ filesystem); resolveToolDefs
 * канонизирует обе стороны, поэтому резолв не зависит от того, как назван сервер.
 */
export const EXPLORE_TOOL_WHITELIST: readonly string[] = [
  // нативные инструменты хаба (без префикса сервера)
  "grep_files",
  "read_file_range",
  // ТЗ-c18 v2 (этап A): read-only навигация по кодовому индексу — субагент
  // delegate_explore получает скелеты/поиск/рефы за сотни токенов вместо
  // многоходовых grep_files + read_file_range по крупным файлам.
  "code_outline",
  "code_search",
  "code_refs",
  // Аудит c22 (P1-6): карта репозитория — первый шаг разведки на незнакомом
  // проекте (кэшируемая, ~1-2k токенов).
  "repo_map",
  // файловая система: только чтение/листинг/поиск
  "fs__read_text_file",
  "fs__read_file",
  "fs__list_directory",
  "fs__directory_tree",
  "fs__search_files",
  // git: статус/диффы/история (без мутаций). ТЗ-5 (c13, C12-7): добавлены
  // git_diff_unstaged/git_diff_staged — навигационные диффы рабочего дерева,
  // без них разведка не видела несмоканные правки.
  "git__git_status",
  "git__git_diff",
  "git__git_diff_unstaged",
  "git__git_diff_staged",
  "git__git_log",
  "git__git_show",
  // serena: символы и паттерны (когда сервер включён). ТЗ-5 (c13, C12-7):
  // get_symbols_overview/find_referencing_symbols — навигационные LSP-чтения.
  "serena__find_symbol",
  "serena__search_for_pattern",
  "serena__get_symbols_overview",
  "serena__find_referencing_symbols",
  // документация и граф кодовой базы. ТЗ-5 (c13, C12-7): get_architecture/
  // get_code_snippet — чтения графа памяти кодовой базы.
  "context7__resolve-library-id",
  "context7__get-library-docs",
  "codebase-memory-mcp__search_graph",
  "codebase-memory-mcp__get_architecture",
  "codebase-memory-mcp__get_code_snippet",
]

export function buildDelegateTools(providerIds: string[]): ExposedTool[] {
  const providerHint =
    providerIds.length > 0
      ? `Доступные провайдеры-воркеры: ${providerIds.join(", ")}. Опустите provider — хаб выберет доступного.`
      : "Провайдеры-воркеры пока не настроены — вызов вернёт ошибку no_provider."
  return [
    {
      name: "delegate",
      description:
        "Делегировать ПОДЗАДАЧУ дешёвой модели-воркеру, чтобы не тратить дорогой контекст оркестратора на " +
        "рутину (обход файлов, сбор данных инструментами, черновые прогоны). Воркер выполнит задачу своими " +
        "итерациями и вернёт КОМПАКТНЫЙ проверенный отчёт (summary + статусы этапов), а не сырые выхлопы. " +
        "Задавайте steps с verify для программной проверки фактами. async:true — фоновый режим (вернётся task_id, " +
        "опрашивайте hub__task_status). " +
        providerHint,
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", description: "Что нужно сделать (формулировка подзадачи для воркера)" },
          steps: {
            type: "array",
            description: "Этапы задачи с опциональной программной верификацией результата фактами",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Короткий идентификатор этапа" },
                description: { type: "string", description: "Что сделать на этом этапе" },
                verify: {
                  type: "object",
                  description:
                    "Программная проверка: tool_call (хаб сам вызовет инструмент), json_path (по отчёту воркера), " +
                    "regex (по summary/артефакту), script (скрипт из белого списка verify-scripts/)",
                  properties: {
                    type: { type: "string", enum: ["tool_call", "json_path", "regex", "script"] },
                    tool: { type: "string" },
                    args: { type: "object" },
                    path: { type: "string" },
                    pattern: { type: "string" },
                    source: { type: "string", enum: ["summary", "artifact"] },
                    scriptId: { type: "string" },
                    expect: {
                      type: "object",
                      properties: {
                        regex: { type: "string" },
                        jsonPath: { type: "string" },
                        equals: {},
                        contains: { type: "string" },
                        gt: { type: "number" },
                        lt: { type: "number" },
                      },
                    },
                  },
                  required: ["type"],
                },
              },
              required: ["id", "description"],
            },
          },
          tools: {
            type: "array",
            items: { type: "string" },
            description:
              'Whitelist инструментов воркера в формате "server__tool" (напр. "fs__read_file"). ' +
              "Воркер не сможет вызвать ничего вне списка. Пусто = чисто текстовая задача без инструментов.",
          },
          context: { type: "string", description: "Доп. контекст для воркера (входные данные, ограничения)" },
          provider: { type: "string", description: "id конкретного провайдера-воркера (иначе выбирается доступный)" },
          model: {
            type: "string",
            description:
              "id конкретной модели провайдера — ротация возьмёт ТОЛЬКО её (воспроизводимый прогон одной модели). " +
              "Требует также provider. Иначе модель выбирает ротатор.",
          },
          budget: {
            type: "object",
            description: "Лимиты задачи (иначе дефолты из llm-providers.json)",
            properties: {
              maxIterations: { type: "number" },
              maxRetries: { type: "number" },
              timeoutMs: { type: "number" },
            },
          },
          async: { type: "boolean", description: "true — фоновый режим: сразу вернуть task_id, статус опрашивать через hub__task_status" },
          imageCritical: { type: "boolean", description: "true — задача требует надёжного распознавания изображений (планировщик предпочтёт vision-модели)" },
          brute: { type: "boolean", description: "true — N параллельных попыток на бесплатном провайдере, побеждает первая верифицированная (иначе игнорируется)" },
        },
        required: ["task"],
      },
    },
    {
      name: "delegate_explore",
      description:
        "READ-ONLY разведка кодовой базы силами субагента-воркера: один вызов — компактная выжимка " +
        "с ответом на вопрос и ссылками `путь:строка`. Используй вместо серий собственных чтений/поисков " +
        "(обход файлов, поиск по коду, «как устроено X и где это правится») — воркер читает своим окном, " +
        "оркестратор получает только выжимку. Воркер НЕ пишет файлы и НЕ исполняет команды: пресет инструментов " +
        "только чтение/поиск. Для правок и исполнения — обычный hub__delegate.",
      inputSchema: {
        type: "object",
        properties: {
          goal: { type: "string", description: "Что нужно узнать о коде (вопрос/цель разведки)" },
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Точки старта: файлы/каталоги относительно корня проекта (если известны)",
          },
          focus: { type: "string", description: "Доп. акценты: что включить в выжимку, куда не лезть" },
          budget: { type: "number", description: "Макс. шагов воркера (по умолчанию 12, потолок 30)" },
        },
        required: ["goal"],
      },
    },
    {
      name: "task_status",
      description:
        "Узнать статус делегированной задачи по task_id (для async-режима hub__delegate). Возвращает тот же " +
        "компактный отчёт: статус (queued/running/verifying/done/failed/escalated/cancelled), статусы этапов, summary, артефакты.",
      inputSchema: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "Идентификатор задачи, возвращённый hub__delegate в async-режиме" },
        },
        required: ["task_id"],
      },
    },
  ]
}

const VERIFY_TYPES: VerifyType[] = ["tool_call", "json_path", "regex", "script"]

function parseVerify(raw: unknown): StepVerify | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const v = raw as Record<string, unknown>
  const type = v.type
  if (typeof type !== "string" || !VERIFY_TYPES.includes(type as VerifyType)) return undefined
  const out: StepVerify = { type: type as VerifyType }
  if (typeof v.tool === "string") out.tool = v.tool
  if (v.args && typeof v.args === "object" && !Array.isArray(v.args)) out.args = v.args as Record<string, unknown>
  if (typeof v.path === "string") out.path = v.path
  if (typeof v.pattern === "string") out.pattern = v.pattern
  if (v.source === "summary" || v.source === "artifact") out.source = v.source
  if (typeof v.scriptId === "string") out.scriptId = v.scriptId
  if (v.expect && typeof v.expect === "object" && !Array.isArray(v.expect)) {
    const e = v.expect as Record<string, unknown>
    out.expect = {
      regex: typeof e.regex === "string" ? e.regex : undefined,
      jsonPath: typeof e.jsonPath === "string" ? e.jsonPath : undefined,
      equals: "equals" in e ? e.equals : undefined,
      contains: typeof e.contains === "string" ? e.contains : undefined,
      gt: typeof e.gt === "number" ? e.gt : undefined,
      lt: typeof e.lt === "number" ? e.lt : undefined,
    }
  }
  return out
}

function parseSteps(raw: unknown): DelegateStep[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const steps: DelegateStep[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const s = item as Record<string, unknown>
    const id = typeof s.id === "string" && s.id.trim() ? s.id.trim() : `step_${steps.length + 1}`
    const description = typeof s.description === "string" ? s.description : ""
    if (!description) continue
    steps.push({ id, description, verify: parseVerify(s.verify) })
  }
  return steps.length > 0 ? steps : undefined
}

function parseBudget(raw: unknown): DelegateBudget | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const b = raw as Record<string, unknown>
  const out: DelegateBudget = {}
  if (typeof b.maxIterations === "number" && b.maxIterations > 0) out.maxIterations = Math.floor(b.maxIterations)
  if (typeof b.maxRetries === "number" && b.maxRetries >= 0) out.maxRetries = Math.floor(b.maxRetries)
  if (typeof b.timeoutMs === "number" && b.timeoutMs > 0) out.timeoutMs = Math.floor(b.timeoutMs)
  return Object.keys(out).length > 0 ? out : undefined
}

/** Разбирает вход hub__delegate в валидный DelegateRequest. Бросает при отсутствии task. */
export function parseDelegateArgs(args: Record<string, unknown>): DelegateRequest {
  const task = typeof args.task === "string" ? args.task.trim() : ""
  if (!task) throw new Error('hub__delegate: требуется параметр "task" (формулировка подзадачи)')
  // Разрешены: серверные инструменты с префиксом `server__tool` И нативные
  // инструменты хаба (grep_files / read_file_range / apply_patch) — они дешевле для воркера,
  // чем полное чтение файлов. Раньше имена без "__" отбрасывались МОЛЧА, и
  // воркер получал «инструменты не разрешены» без намёка на причину (Д49).
  // c17 (аудит c16, §3.2): apply_patch добавлен в делегируемые — раньше оркестратор ROUTER
  // не мог передать воркеру самый токен-эффективный инструмент правок (−20–35% выходных
  // токенов против fs__edit_file), а парсер отвергал tasks с ним ошибкой «неизвестные
  // инструменты». Откат гарантирован: classifyWriteCall извлекает пути из заголовков
  // патча (patchHeaderPaths) и снимает baseline на каждый файл.
  const NATIVE_DELEGABLE = new Set(["grep_files", "read_file_range", "apply_patch"])
  const rawTools = Array.isArray(args.tools) ? args.tools : undefined
  const tools = rawTools?.filter(
    (t): t is string => typeof t === "string" && (t.includes("__") || NATIVE_DELEGABLE.has(t)),
  )
  if (rawTools && tools && tools.length < rawTools.length) {
    const dropped = rawTools.filter((t) => typeof t !== "string" || !(String(t).includes("__") || NATIVE_DELEGABLE.has(String(t))))
    throw new Error(
      `hub__delegate: неизвестные инструменты в "tools": ${dropped.map((d) => JSON.stringify(d)).join(", ")}. ` +
        `Допустимы имена вида server__tool (см. tools/list) и нативные: ${[...NATIVE_DELEGABLE].join(", ")}.`,
    )
  }
  // Д49: задача текстом требует инструменты (упоминает имена вида server__tool
  // или нативные), а параметр tools пуст. Без заслона воркер получает запрет на
  // инструменты и МОЖЕТ сфабриковать успех («файл создан»), не сделав ни одного
  // вызова — поймано на живом прогоне. Отклоняем сразу, до расхода токенов.
  if (!tools || tools.length === 0) {
    const mentioned = new Set<string>()
    for (const m of task.matchAll(/\b([a-z][a-z0-9-]*__[a-z][a-z0-9_]*)\b/gi)) mentioned.add(m[1])
    for (const n of NATIVE_DELEGABLE) if (task.includes(n)) mentioned.add(n)
    if (mentioned.size > 0) {
      throw new Error(
        `hub__delegate: задача упоминает инструменты (${[...mentioned].join(", ")}), но параметр "tools" не передан — ` +
          `воркер не сможет их вызвать. Передайте их в "tools" или уберите упоминания из задачи.`,
      )
    }
  }
  // Пин модели без провайдера неоднозначен: один и тот же id (напр. "openai/gpt-oss-120b")
  // встречается у нескольких провайдеров, и хаб молча выбрал бы произвольного —
  // ровно та подмена, от которой пин и должен защищать. Требуем provider явно.
  const model = typeof args.model === "string" ? args.model.trim() : ""
  const providerArg = typeof args.provider === "string" ? args.provider.trim() : ""
  if (model && !providerArg) {
    throw new Error('hub__delegate: параметр "model" требует также "provider" — один id модели может быть у нескольких провайдеров.')
  }
  return {
    task,
    steps: parseSteps(args.steps),
    tools: tools && tools.length > 0 ? tools : undefined,
    context: typeof args.context === "string" ? args.context : undefined,
    provider: typeof args.provider === "string" ? args.provider.trim() || undefined : undefined,
    model: model || undefined,
    budget: parseBudget(args.budget),
    async: args.async === true,
    imageCritical: args.imageCritical === true ? true : undefined,
    brute: args.brute === true ? true : undefined,
    // Внутренний признак: подзадачу поставил агент-роутер (в схеме инструмента
    // его нет). Внешним вызовам он недоступен — callFromEndpoint снимает поле
    // до разбора, поэтому здесь достаточно простого чтения.
    agentRouter: args.agent_router === true ? true : undefined,
    tokenEconomy: typeof args.agent_token_economy === 'boolean' ? args.agent_token_economy : undefined,
    // Эндпоинт раздающего: подзадача мягко избегает его при выборе (пулы могут
    // пересекаться по составу). Тоже внутреннее поле, снимается вместе с
    // agent_router в callFromEndpoint.
    avoidEndpoint: parseAgentEndpoint(args.agent_endpoint),
    // ТЗ V39-06: внутренний потолок входа (снимается у внешних вызовов).
    maxInputTokens: typeof args.agent_input_budget === "number" && Number.isFinite(args.agent_input_budget) && args.agent_input_budget > 0 ? Math.floor(args.agent_input_budget) : undefined,
  }
}

/** Разбор внутреннего поля agent_endpoint: {providerId, model} или ничего. */
function parseAgentEndpoint(raw: unknown): { providerId: string; model: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const o = raw as Record<string, unknown>
  const providerId = typeof o.providerId === "string" ? o.providerId.trim() : ""
  const model = typeof o.model === "string" ? o.model.trim() : ""
  return providerId && model ? { providerId, model } : undefined
}

/** Разобранные аргументы delegate_explore (S5, полная версия; ТЗ-c22 E-01b —
 *  includeTargetBodies/thorough для контракта Task Context Pack). */
export interface DelegateExploreArgs {
  goal: string
  paths: string[]
  focus?: string
  budget?: number
  /** Дословные тела ключевых символов в targets (по умолчанию true). */
  includeTargetBodies?: boolean
  /** Углублённая разведка: повышенный бюджет итераций и ответа. */
  thorough?: boolean
}

/**
 * Разбирает вход hub__delegate_explore. Параметров tools/steps/async у схемы
 * инструмента НЕТ: пресет read-only и синхронность — часть контракта, а не
 * выбор модели. Если модель попытается подсунуть их в аргументах, они просто
 * игнорируются (лишние ключи не отбрасывают вызов).
 */
export function parseDelegateExploreArgs(args: Record<string, unknown>): DelegateExploreArgs {
  const goal = typeof args.goal === "string" ? args.goal.trim() : ""
  if (!goal) throw new Error('hub__delegate_explore: требуется параметр "goal" (что нужно узнать о коде)')
  const paths = (Array.isArray(args.paths) ? args.paths : [])
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .map((p) => p.trim())
    .slice(0, 12)
  const focus = typeof args.focus === "string" && args.focus.trim() ? args.focus.trim() : undefined
  let budget: number | undefined
  if (typeof args.budget === "number" && Number.isFinite(args.budget)) {
    budget = Math.min(30, Math.max(1, Math.floor(args.budget)))
  }
  const includeTargetBodies = typeof args.includeTargetBodies === "boolean" ? args.includeTargetBodies : undefined
  const thorough = args.thorough === true ? true : undefined
  return { goal, paths, focus, budget, includeTargetBodies, thorough }
}

/** Алиасы префиксов серверов в пресете разведки (fs ↔ filesystem). */
const EXPLORE_PREFIX_ALIASES: Record<string, string> = { fs: "filesystem", filesystem: "fs" }

/**
 * Сборка DelegateRequest для read-only разведки. Чистая функция — менеджер
 * передаёт сюда контекст чата (каталог проекта и разрешённые серверы), а тесты
 * проверяют сборку без поднятия хаба.
 *
 * allowedServers (B10): серверы, выключенные в проекте, из пресета убираются —
 * воркеру не должны доставаться инструменты, которые проект запретил. Пустой
 * список/undefined = без фильтра (внешний вызов без контекста проекта).
 */
export function buildExploreDelegateRequest(
  args: Record<string, unknown>,
  opts: { projectDir?: string; allowedServers?: string[] } = {},
): DelegateRequest {
  const parsed = parseDelegateExploreArgs(args)
  const base = typeof opts.projectDir === "string" && opts.projectDir.trim() ? opts.projectDir.trim() : undefined
  const lines: string[] = [
    "READ-ONLY разведка кодовой базы. Ничего не создавай и не правь — только чтение, поиск, листинг.",
    `Вопрос: ${parsed.goal}`,
  ]
  if (base) {
    // Живой урок c10: относительный путь у файлового MCP-сервера резолвится
    // от cwd ЕГО процесса (корень хаба), а не от каталога проекта — воркер,
    // получив относительные точки старта, уводил разведку в чужой репозиторий
    // и исчерпывал окно. Поэтому база всегда разворачивается в абсолютные
    // пути, и воркеру прямо сказано передавать инструментам абсолютные пути.
    lines.push(
      `Базовый каталог проекта: ${base}`,
      `ВСЕ пути в вызовах инструментов — АБСОЛЮТНЫЕ, с основой ${base} (относительный путь файловый сервер резолвит от чужого cwd — не полагайся на него).`,
    )
  }
  if (parsed.paths.length > 0) {
    const resolved = base ? parsed.paths.map((p) => (path.isAbsolute(p) ? p : path.resolve(base, p))) : parsed.paths
    lines.push(`Точки старта: ${resolved.join(", ")}`)
  }
  if (parsed.focus) lines.push(`Акценты/ограничения: ${parsed.focus}`)
  // ТЗ-c22 (E-01b): контракт выжимки «Task Context Pack (готово к патчу)» —
  // главная причина двойной траты токенов разведки был общий пересказ
  // («ошибка где-то около строки 4700»), после которого оркестратор всё
  // равно перечитывал файл перед apply_patch. Теперь разведчик ОБЯЗАН
  // вернуть дословные тела ключевых символов (суммарно ≤ 120 строк) и список
  // отброшенных тупиков — повторный обход закрыт.
  const includeTargetBodies = parsed.includeTargetBodies !== false
  lines.push(
    "Формат ответа — Task Context Pack (СТРОГО, готов к патчу без повторного чтения):",
    "1. summary — прямой ответ на вопрос, 2–4 предложения со ссылками `путь:строка`;",
    "2. discarded — какие файлы/гипотезы проверены и отброшены как нерелевантные (1–3 строки; оркестратор НЕ должен тратить ходы на их повторную проверку);",
    "3. files — релевантные файлы, по 1 строке роли на файл;",
    includeTargetBodies
      ? "4. targets — 1–3 ключевых символа/участка для правки: точный path, symbol, startLine..endLine и ДОСЛОВНЫЙ код тела с номерами строк (суммарно ≤ 120 строк) — этого должно хватить для немедленного apply_patch;"
      : "4. targets — 1–3 ключевых символа/участка: path, symbol, startLine..endLine (тела не вставляй);",
    "5. relations — 1-hop сигнатуры вызывающих/вызываемых и DOM/CSS/роут-связи (без полных тел).",
    "Жёсткий бюджет ответа: ≤ 1500–2000 токенов" + (parsed.thorough ? " (thorough: до 3000)" : "") + ". Целые файлы и длинные цитаты сверх targets не вставляй.",
  )
  const allowed = opts.allowedServers && opts.allowedServers.length > 0 ? opts.allowedServers : null
  const tools = allowed
    ? EXPLORE_TOOL_WHITELIST.filter((name) => {
        const i = name.indexOf("__")
        if (i <= 0) return true // нативные инструменты хаба — вне фильтра серверов
        const prefix = name.slice(0, i)
        return allowed.includes(prefix) || (EXPLORE_PREFIX_ALIASES[prefix] ? allowed.includes(EXPLORE_PREFIX_ALIASES[prefix]) : false)
      })
    : [...EXPLORE_TOOL_WHITELIST]
  return {
    task: lines.join("\n"),
    tools,
    budget: { maxIterations: parsed.budget ?? 12 },
    // Синхронно всегда: выжимка нужна текущему ходу оркестратора, параметра
    // async у схемы нет (см. parseDelegateExploreArgs).
    agentRouter: args.agent_router === true ? true : undefined,
    tokenEconomy: typeof args.agent_token_economy === "boolean" ? args.agent_token_economy : undefined,
    avoidEndpoint: parseAgentEndpoint(args.agent_endpoint),
    // ТЗ V39-06: внутренний потолок входа (снимается у внешних вызовов).
    maxInputTokens: typeof args.agent_input_budget === "number" && Number.isFinite(args.agent_input_budget) && args.agent_input_budget > 0 ? Math.floor(args.agent_input_budget) : undefined,
  }
}
