import { urlBelongsToProject } from "./goal-decision"
import type { ToolDef } from "../../protocol"
import { classifyWriteCall, patchHeaderPaths } from "../../delegate/file-edits"
import { effectiveCalls } from "../../effective-calls"
import { safeParseRecordArgs } from "./records"
import { isWriteLikeCall } from "../loop-guard"
/**
 * ТЗ-АРХ-4-АУДИТ (P0-01/P0-04): детерминированные веб-гейты и тексты
 * завершения режима «Добиваться окончания». Выделено из session-utils.ts
 * (бюджет строк R5): предикаты чистые, тестируются напрямую (матрица G4).
 */
/** ТЗ-АРХ-4-АУДИТ (P0-04): дополнение к PERSIST_PROBE для веб-проектов БЕЗ
 * браузерных MCP — модель узнаёт ДО первого «yes», что динамическая проверка
 * невозможна и что повторный «yes» после статической проверки будет принят
 * с пометкой «без браузерской проверки». */
export const PERSIST_PROBE_BROWSER_UNAVAILABLE_SUFFIX =
  " Это веб-проект, но браузерные инструменты (pw__* / cdt__*) не подключены — динамическая проверка невозможна. " +
  "Проверь результат статически (перечитай изменённые файлы, сверь имена/селекторы/маршруты); первый «yes» получит отповедь, повторный после статической проверки — принимается с пометкой «без браузерной проверки»."

/** Отповедь на «yes» без браузерной проверки веб-проекта.
 * c17 (аудит c16, D-07): требование «запусти dev-сервер сам» убрано —
 * run_command строго синхронный и по таймауту убивает всё дерево процессов
 * (killTree): попытка поднять next dev/vite вешала шаг на 60–600с и убивала
 * сервер до браузерной проверки. Вместо этого — адрес уже открытой панели
 * браузера проекта (project.settings.browserUrl), который пользователь
 * запускает сам, либо файловая навигация для статических проектов. */
export const PERSIST_BROWSER_REBUKE =
  "Ты ответил yes, но это веб-проект, а браузерная проверка не проводилась. " +
  "Открой страницу в браузере (инструменты pw__* / cdt__*): для статического HTML передай в navigate " +
  "абсолютный путь к файлу (хаб сам превратит его в рабочий URL); если у проекта есть адрес уже " +
  "работающего сервера разработки (панель браузера проекта) — открой именно его, НЕ пытайся сам " +
  "запускать долгоживущий dev-сервер через run_command (команда синхронная — она зависнет и будет " +
  "убита по таймауту). Проверь консоль на ошибки, сделай скриншот и убедись, что интерфейс реально " +
  "работает. Отвечай yes только после успешной проверки."

/** Отповедь на «yes» после навигации, но без чтения консоли. */
export const PERSIST_CONSOLE_REBUKE =
  "Ты ответил yes и открыл страницу, но консоль браузера не проверена. " +
  "Страница может открываться и при этом сыпать ошибки в консоль — это не проверка. " +
  "Прочитай сообщения консоли инструментом (например list_console_messages / console_messages), " +
  "убедись, что ошибок нет, исправь найденные и отвечай yes только после чистой консоли."

/** ТЗ-АРХ-4-АУДИТ (P0-04): консоль ПРОЧИТАНА, но в ней есть ошибки — «yes»
 * не принимается, пока ошибки не исправлены и консоль не перечитана чистой. */
export const PERSIST_CONSOLE_ERRORS_REBUKE =
  "Ты ответил yes, но в консоли браузера есть ошибки — это провал проверки, а не её прохождение. " +
  "Исправь причину каждой ошибки, перечитай консоль инструментом и убедись, что она чиста. " +
  "Отвечай yes только после чистого повторного чтения консоли."

/** ТЗ-АРХ-4-АУДИТ (P0-04): веб-правки есть, а браузерных MCP не подключено.
 * Динамическая проверка невозможна — быстрый «yes» не принимается; после
 * статической самопроверки повторный «yes» принимается с ЧЕСТНОЙ пометкой
 * «без браузерной проверки» (это не «проверено»). */
export const PERSIST_BROWSER_UNAVAILABLE_REBUKE =
  "Ты ответил yes, но это веб-проект, а браузерные инструменты (pw__* / cdt__*) не подключены — " +
  "динамическая проверка страницы невозможна. Проверь результат статически: перечитай изменённые файлы, " +
  "сверь имена/селекторы/маршруты, которые затронула правка, убедись в целостности структуры. " +
  "Если статически всё сходится — ответь yes ещё раз: работа будет принята с пометкой «без браузерной проверки». " +
  "Сообщать пользователю о необходимости подключить браузерные MCP для полноценной проверки."

/** ТЗ-АРХ-4-АУДИТ (P0-01, G1): в ответе неприменённая правка — код текстом
 * не считается сделанной работой. */
export const PERSIST_UNAPPLIED_CODE_REBUKE =
  "Ты ответил yes, но в ответе неприменённая правка: код/дифф текстом или прямая инструкция внести изменение вручную. " +
  "Пользователь не выполняет инструменты — примени правку сам (apply_patch / инструмент записи), затем перечитай изменённое место. " +
  "Отвечай yes только когда изменение реально записано в файлы."

/** ТЗ-АРХ-4-АУДИТ (P0-01, G1): «зелёный текст после проваленного теста» —
 * последний прогон проверок провален, слова о готовности не принимаются. */
export const PERSIST_FAILED_CHECK_REBUKE =
  "Ты ответил yes, но последний прогон проверок в этом задании провален. Слова о готовности не заменяют результат: " +
  "исправь причины провала, перезапусти проверку и добейся чистого прогона. " +
  "Отвечай yes только после реально пройденной проверки."

/** ТЗ-АРХ-4-АУДИТ (P0-04): детерминированная оценка результата чтения консоли.
 * Ошибкой считается сообщение уровня error/exception/uncaught/fatal либо
 * типичное имя JS-ошибки — по фактическому тексту результата вызова,
 * а не по имени инструмента (аудит: «проверка консоли засчитывалась по
 * имени, без оценки результата»). */
const CONSOLE_ERROR_MARKERS =
  /(?:^|[^a-zA-Zа-яА-ЯёЁ])(?:errors?|exceptions?|uncaught|fatal|typeerror|referenceerror|syntaxerror|unhandledrejection|failed to (?:fetch|load|execute))(?:[^a-zA-Zа-яА-ЯёЁ]|$)|[✗✘]/i
/** ARCH5 §3.4 п.3: фразы нулевого счёта / отрицания ошибок («0 errors»,
 * «No console errors», «нет ошибок», «ошибок нет») вырезаются ДО проверки
 * маркеров — чистая консоль больше не признаётся `errors`. Смешанный вывод
 * («0 errors\nTypeError: boom») остаётся ошибочным: реальный маркер уцелеет. */
const CONSOLE_NO_ERRORS_PHRASES =
  /(?<![\p{L}\p{N}_])(?:0|no|zero)\s+(?:console\s+)?(?:errors?|exceptions?)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:нет\s+(?:ни\s+одной\s+)?ошиб(?:ок|ки)|ошибок\s+нет|без\s+ошибок)(?![\p{L}\p{N}_])/giu
export function consoleResultHasErrors(result: string): boolean {
  if (!result) return false
  return CONSOLE_ERROR_MARKERS.test(result.replace(CONSOLE_NO_ERRORS_PHRASES, " "))
}

/** ТЗ-АРХ-4-АУДИТ (P0-04): целится ли навигация в нужный проект.
 * file://-адрес обязан лежать под корнем проекта (чужая вкладка/чужой файл
 * не засчитываются как проверка); http(s)-адрес — превью проекта, статически
 * опровергнуть его нельзя, засчитываем. Навигация без URL в аргументах —
 * не доказательство. */
export function navigationTargetInProject(name: string, argsJson: string, projectRoot?: string, previewUrls: readonly string[] = []): boolean {
  void name
  let args: Record<string, unknown> = {}
  try { args = JSON.parse(argsJson || "{}") } catch { return false }
  const raw = args.url ?? args.target ?? args.address ?? args.path
  if (typeof raw !== "string" || !raw.trim()) return false
  if (!projectRoot) return false
  // ТЗ V39-03: «любая непустая строка не file://» больше НЕ адрес проекта —
  // только file:// / файловый прокси хаба под корнем либо origin известного
  // превью проекта (решение по итоговому URL — core/goal-decision.ts).
  return urlBelongsToProject(raw.trim(), projectRoot, previewUrls)
}

/* ------------------------------------------------------------------------- *
 * ARCH5 §3.5: веб-предикаты инструментов (перенесены из session-utils.ts,
 * реэкспорт там сохранён). Чистые функции классификации по имени/аргументам.
 * ------------------------------------------------------------------------- */

/** Префиксы инструментов браузерных MCP хаба: Playwright (pw__) и Chrome DevTools (cdt__). */
export const BROWSER_TOOL_PREFIXES = ["pw__", "cdt__"] as const

/** Есть ли среди инструментов браузерные MCP. */
export function hasBrowserTools(tools: ReadonlyArray<Pick<ToolDef, "name">>): boolean {
  return tools.some((t) => BROWSER_TOOL_PREFIXES.some((p) => t.name.startsWith(p)))
}

/**
 * Эвристика «веб-файл» по пути из аргументов fs-инструментов: .html/.css —
 * веб всегда; .js/.jsx/.ts/.tsx — веб внутри типовой структуры (app/pages/src).
 */
export const WEB_FILE_RE = /\.(html?|css)(["']|$)|(^|[/\\])(app|pages|src)[/\\][^"']*\.(jsx?|tsx?)(["']|$)/i

/** Пишущий fs-инструмент, целящий в веб-файл (по JSON аргументов; развёрнутая
 *  классификация — обёртки call_tool/batch_call и пути заголовков apply_patch). */
export function isWebWrite(name: string, argsJson: string): boolean {
  const unwrapped = effectiveCalls({ name, arguments: safeParseRecordArgs(argsJson) })
  return unwrapped.some(inner => {
    if (!(Boolean(classifyWriteCall(inner.name, inner.arguments)) || isWriteLikeCall(inner.name))) return false
    const args = inner.arguments ?? {}
    if (WEB_FILE_RE.test(JSON.stringify(args))) return true
    const classified = classifyWriteCall(inner.name, args)
    const paths = [...(classified?.paths ?? [])]
    if (typeof args.patch === "string") paths.push(...patchHeaderPaths(args.patch))
    return paths.some(target => WEB_FILE_RE.test(target) || WEB_FILE_RE.test(JSON.stringify(target)))
  })
}

/**
 * Путь файловой системы → file://-URL, либо null, если строка не путь.
 * POSIX /a/b.html → file:///a/b.html; C:\\p\\i.html → file:///C:/p/i.html;
 * UNC \\\\srv\\share\\a.html → file://srv/share/a.html. Уже-URL не трогаем.
 */
export function fsPathToFileUrl(raw: string): string | null {
  const s = raw.trim()
  if (s === "") return null
  // Диск проверяется ДО схемы: «C:\…» формально подходит под грамматику схемы.
  if (/^[a-zA-Z]:[\\/]/.test(s)) return encodeURI(`file:///${s[0]}:${s.slice(2).replace(/\\/g, "/")}`)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return null // уже есть схема
  if (s.startsWith("\\\\")) return encodeURI(`file://${s.slice(2).replace(/\\/g, "/")}`)
  if (s.startsWith("/")) return encodeURI(`file://${s}`)
  return null
}

/** Браузерный navigate-инструмент любого поддерживаемого MCP (cdt__*, pw__*). */
export function isBrowserNavigateTool(name: string): boolean {
  return /(^|__)(navigate|navigate_page|browser_navigate)$/.test(name)
}

/** Браузерный инструмент чтения консоли (cdt__list_console_messages и т.п.). */
export function isConsoleTool(name: string): boolean {
  return BROWSER_TOOL_PREFIXES.some((p) => name.startsWith(p)) && name.includes("console")
}

/** Браузерный инструмент скриншота (cdt__take_screenshot, pw__browser_take_screenshot). */
export function isScreenshotTool(name: string): boolean {
  return BROWSER_TOOL_PREFIXES.some((p) => name.startsWith(p)) && name.includes("screenshot")
}
