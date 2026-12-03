/**
 * Классификация инструментов для Coding Agent: что считать опасным
 * (подтверждение) и что разрешено в режиме плана (только чтение).
 *
 * Переиспользует образцы хаба, а не дублирует их: WRITE_TOOL_RE ловит правки
 * файлов (write/edit/delete/move/...), classifyToolSafety — исполнение
 * произвольного кода (bash/shell/exec). Политика fail-closed: незнакомое имя
 * в режиме «спрашивать всё» подтверждается, в режиме плана — блокируется,
 * если не доказана безобидность.
 */

import { WRITE_TOOL_RE } from "@/lib/mcp-hub/delegate/file-edits"
import type { AgentChat, ConfirmMode, PoolMode } from "./types"
import type { ToolCall } from "../protocol"
import { classifyWriteCall } from "../delegate/file-edits"
import { isBrowserNavigateTool, fsPathToFileUrl } from "./core/web-gates"
import { isDelegationCall } from "./delegation-context"
import { withDelegationField } from "./session-utils"
import { classifyToolSafety } from "@/lib/mcp-hub/tool-safety"
import { effectiveCalls, type EffectiveCall, type EffectiveCallInput } from "../effective-calls"
import { estimateTextTokens } from "./token-estimate"
import { isPageSnapshotTool } from "../snapshot-digest"

function splitPrefixed(name: string): { server: string; bare: string } {
  const i = name.lastIndexOf("__")
  return i === -1 ? { server: "", bare: name } : { server: name.slice(0, i), bare: name.slice(i + 2) }
}

/** Имена встроенных «псевдоинструментов» хаба: не инструменты серверов.
 *  ТЗ-3 (B6): notes__read/notes__write и search_tools — тоже мета: они меняют
 *  только панель заметок/поиск схем, но не файлы, и раньше засчитывались за
 *  realWork и попадали в evidenceCandidates как ложные «чтения диска». */
export const META_TOOL_NAMES = new Set([
  // ARCH7 7.6 (§4.2): recall — единый инструмент дочитки; context__recall — его алиас (старые истории).
  "recall",
  "context__recall",
  "recovery__resolve",
  "tasks__set",
  "tasks__advance",
  "ask_user",
  "notes__read",
  "notes__write",
  "search_tools",
])
export function isMetaToolName(name: string): boolean {
  return META_TOOL_NAMES.has(name)
}

/** Мета-вызов с учётом обёрток: call_tool({ name: "search_tools" }) — тоже
 *  мета-вызов (ТЗ-3 B6): не считается realWork и не является чтением диска. */
export function isMetaCall(call: EffectiveCallInput): boolean {
  if (isMetaToolName(call.name)) return true
  const unwrapped = effectiveCalls(call)
  return unwrapped.length > 0 && unwrapped.every(inner => isMetaToolName(inner.name))
}

/**
 * Опасный инструмент = меняет состояние мира: правит файлы, исполняет код,
 * шлёт наружу (git push, deploy). В режиме confirm=dangerous такие ждут кнопки.
 */
export function isDangerousTool(prefixedName: string, description?: string): boolean {
  const { server, bare } = splitPrefixed(prefixedName)
  if (WRITE_TOOL_RE.test(bare)) return true
  if (classifyToolSafety(server, bare, description).blocked) return true
  // Сетевые/публикующие действия, которые WRITE_TOOL_RE не ловит.
  if (/push|deploy|publish|send|kill|drop|truncate|remove|uninstall/i.test(bare)) return true
  return false
}

/**
 * Явно read-only классы: чтение, поиск, листинги, снимки экрана. Всё
 * остальное в режиме плана блокируется — недоказанная безобидность
 * приравнивается к опасности (незнакомый инструмент может писать).
 */
const READONLY_RE =
  /^(read|get|list|search|grep|glob|find|stat|head|tail|cat|fetch|query|describe|inspect|show|view|browse|screenshot|snapshot|status|diff|log|check|lookup|count|peek|resolve|watch)(_|$)|(_|^)(read|list|search|get|info|status)$/i

/** ТЗ-c18 v2 (этап B): навигационные инструменты индекса — read-only (алиасы оставлены для старых историй). */
const CODE_INDEX_TOOL_RE = /^(?:code_outline|code_search|code_refs|code_symbol|code_impact|repo_map)$/

export function isReadOnlyTool(prefixedName: string, description?: string): boolean {
  if (prefixedName === "recall" || prefixedName === "context__recall") return true
  // S13 (ТЗ §2.3/§3.4 п.1): take_snapshot/browser_snapshot не читаются READONLY_RE
  // (имя начинается с "take_", а не с "snapshot") — для read-only+economy это
  // блокировало дайджест снимка вместо выдачи оглавления. Снимок страницы не
  // меняет состояние — безопасное чтение, как recall/code-index выше.
  if (isPageSnapshotTool(prefixedName)) return true
  if (CODE_INDEX_TOOL_RE.test(splitPrefixed(prefixedName).bare)) return true
  if (isDangerousTool(prefixedName, description)) return false
  const { bare } = splitPrefixed(prefixedName)
  return READONLY_RE.test(bare)
}

/**
 * Ревью tz13-c4 (порядок правок 4): классификация вызова с РАЗВЁРНУТОЙ обёрткой.
 *
 * call_tool/batch_call разворачиваются через effectiveCalls (как это уже
 * делалось для classifyWriteCall в needsConfirm). Иначе чтение через обёртку
 * считалось записью: (а) не попадало в параллельную предвыборку, (б) открывало
 * запись в журнале действий, (в) блокировалось при незакрытом recovery.
 * Встроенные псевдоинструменты (recall и пр.) обёрткой не считаются
 * чтением: у них своя локальная обработка в цикле хода.
 */
export function isReadOnlyCall(call: EffectiveCall, description?: string): boolean {
  return effectiveCalls(call).every(
    inner => !isMetaToolName(inner.name) && isReadOnlyTool(inner.name, inner.name === call.name ? description : undefined),
  )
}

/**
 * Консольные (shell) инструменты: исполнение команд. Живой стенд c11 показал
 * главный обход файрвола чтений: после блокировки read-only вызовов модель
 * переключалась на run_command (cat/grep через консоль) — окно оркестратора
 * продолжало платить за сырой вывод. c12 (решение владельца): консоль — то же
 * «прямое взаимодействие», что и чтения. Список имён общий с loop-guard
 * (detectExitFailure): префиксованные имена (hub__run_command) сравниваются
 * по bare-имени после последнего "__".
 */
export const SHELL_TOOL_RE = /^(run_command|bash|exec_command|execute_command)$/i

export function isConsoleTool(prefixedName: string): boolean {
  const { bare } = splitPrefixed(prefixedName)
  return SHELL_TOOL_RE.test(bare)
}

/**
 * c17 (аудит c16, D-07): разрушительные команды, запрещённые в режиме
 * «Добиваться окончания». Там needsConfirm выключен ЦЕЛИКОМ (карточки
 * ставят автономный ход на паузу) — denylist остаётся единственным заслоном
 * для безвозвратных операций. Список консервативный: рутина (rm одного
 * файла, git push, git reset без --hard) не блокируется.
 */
const DESTRUCTIVE_COMMAND_RES: RegExp[] = [
  // rm с рекурсией И силой в любой комбинации флагов (-rf/-fr/-r -f/--recursive --force)
  /\brm\s+(?:-{1,2}[\w-]+\s+)*-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)[a-z]*\b/i,
  /\brm\b(?=[^|;&]*\s(?:-[a-z]*r\b|--recursive\b))(?=[^|;&]*\s(?:-[a-z]*f\b|--force\b))/i,
  // принудительный push и жёсткий сброс истории
  // Аудит c22 (P2-5): --force-with-lease НЕ блокируется — безопасная команда
  // (отклоняется сам git, если ветка ушла вперёд). Негативный просмотр
  // (?!-with-lease) не даёт \b совпасть на дефисе внутри --force-with-lease.
  /\bgit\s+push\b[^|;&]*(?:\s--force(?!-with-lease)(?:\s|$)|\s-f\b)/i,
  /\bgit\s+reset\b[^|;&]*\s--hard\b/i,
  // уничтожение файловых систем и остановка машины
  /\b(?:mkfs(?:\.\w+)?|shutdown|reboot|halt|poweroff|wipefs|shred)\b/i,
  /\bdd\b[^|;&]*\bof=\/dev\/\w/i,
  // Windows-аналоги
  /\brd\b[^|;&]*\s\/s\b/i,
  /\bdel\b[^|;&]*\s\/[a-z]*s/i,
  /\bformat\s+[a-z]:/i,
  // ТЗ-c22 (B-11b): git clean с -f / --force (в т.ч. -fd/-fdx/-fx) —
  // безвозвратное удаление untracked-файлов.
  /\bgit\s+clean\b[^|;&]*(?:\s-[a-z]*f[a-z]*\b|\s--force\b)/i,
  // git checkout -- . / git checkout . / git restore . — массовый сброс рабочего
  // дерева (сброс корня `.` / `*` / `:/` блокируем; одиночный файл — нет).
  /\bgit\s+(?:checkout|restore)\b[^|;&]*(?:\s--\s+|\s+)(?:\.(?:\/)?|\*|:\/\*)(?:\s|$)/,
  // find с -delete или -exec rm
  /\bfind\b[^|;&]*\s-delete\b/i,
  /\bfind\b[^|;&]*\s-exec(?:dir)?\s+rm\b/i,
  // Однострочники node/python/perl/ruby с рекурсивным/массовым удалением ФС
  // (внутри кавычек бывает `;` — класс [^|&] не режет его).
  /\bnode\b[^|&]*\s(?:-e|--eval)\b[^|&]*\b(?:rmSync|rmdirSync|unlinkSync|promises\.rm|fs\.rm)\b/i,
  /\bpython3?\b[^|&]*\s-c\b[^|&]*\b(?:shutil\.rmtree|os\.remove|os\.unlink|os\.rmdir|Path\([^)]*\)\.unlink)\b/i,
  /\b(?:perl|ruby)\b[^|&]*\s-e\b[^|&]*\b(?:rmtree|rm_rf|unlink)\b/i,
  // PowerShell Remove-Item с рекурсией (в т.ч. сокращения -r -fo)
  /\bremove-item\b(?=[^|;&]*\s-r(?:ecurse)?\b)(?=[^|;&]*\s-fo(?:rce)?\b)/i,
  // Системный chmod/chown на корень
  /\b(?:chmod|chown)\b[^|;&]*\s-R\b[^|;&]*\s\/(?:\s|$)/,
  // Деструктивные DDL в CLI БД
  /\b(?:psql|mysql|sqlite3|mongosh)\b[^|;&]*\bDROP\s+(?:DATABASE|SCHEMA|TABLE)\b/i,
]

/** ТЗ-c22 (B-11b): паттерны уровня ПАЙПЛАЙН-ЦЕПОЧКИ — проверяются ДО
 * разрезания по одиночному `|`: загрузка из сети и немедленное исполнение
 * (curl|wget ... | sh/bash/python/node/pwsh) и xargs rm -rf. Раньше сплит
 * по `[;|\n]` разрезал `curl ... | sh` на два безобидных сегмента, и паттерн
 * никогда не срабатывал. */
const DESTRUCTIVE_PIPELINE_RES: RegExp[] = [
  // Загрузка и немедленное исполнение из сети: curl/wget ... | sh/bash/zsh/python/node/pwsh
  /\b(?:curl|wget)\b[^;&\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|a)?sh\b/i,
  /\b(?:curl|wget)\b[^;&\n]*\|\s*(?:sudo\s+)?(?:pwsh|powershell|python3?|node|perl|ruby)\b/i,
  // PowerShell: iwr / Invoke-WebRequest / irm | iex / Invoke-Expression
  /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^;&\n]*\|\s*(?:iex|invoke-expression)\b/i,
  // xargs с rm -rf / del
  /\bxargs\b[^;&\n]*\brm\s+(?:-{1,2}[\w-]+\s+)*-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)[a-z]*\b/i,
]

/** Разделители команд (&&/||/;/\n) — ТОЛЬКО вне кавычек: однострочники
 *  вида python3 -c "import x; os.remove(...)" не должны разрезаться по `;`
 *  внутри кавычек (иначе разрушительная часть пряталась от проверки). */
function splitCommandPipelines(command: string): string[] {
  const pipelines: string[] = []
  let current = ""
  let quote: string | null = null
  for (let i = 0; i < command.length; i++) {
    const char = command[i]
    if (quote) {
      if (char === "\\" && i + 1 < command.length) { current += char + command[++i]; continue }
      if (char === quote) quote = null
      current += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue }
    const two = command.slice(i, i + 2)
    if (two === "&&" || two === "||") { pipelines.push(current); current = ""; i++; continue }
    if (char === ";" || char === "\n") { pipelines.push(current); current = ""; continue }
    current += char
  }
  pipelines.push(current)
  return pipelines.filter(pipeline => pipeline.trim().length > 0)
}

/**
 * Разрушительная ли команда внутри вызова (в т.ч. обёрнутого в
 * batch_call/call_tool): возвращает сегмент-нарушитель для диагностики
 * либо null. Сегменты составной команды («cd x && rm -rf .») проверяются
 * по отдельности — разделители не дают разрушительной части спрятаться.
 * ТЗ-c22 (B-11b): двухуровневая проверка — сперва пайплайн-цепочки ЦЕЛИКОМ
 * (сплит по &&/||/;/\n вне кавычек, БЕЗ разрезания по одиночному `|`, чтобы
 * ловить `curl ... | sh`), затем одиночные сегменты внутри каждого пайплайна.
 */
export function destructiveShellCommand(call: EffectiveCall): string | null {
  for (const inner of effectiveCalls(call)) {
    if (!isConsoleTool(inner.name)) continue
    const command = String(inner.arguments?.command ?? inner.arguments?.cmd ?? "")
    if (!command) continue
    for (const pipeline of splitCommandPipelines(command)) {
      for (const re of DESTRUCTIVE_PIPELINE_RES) {
        if (re.test(pipeline)) return pipeline.trim().slice(0, 120)
      }
      for (const segment of pipeline.split("|")) {
        for (const re of DESTRUCTIVE_COMMAND_RES) {
          if (re.test(segment)) return segment.trim().slice(0, 120)
        }
      }
    }
  }
  return null
}

/**
 * Консольный вызов с развёрнутой обёрткой: batch_call/[read, run_command]
 * исполняет команды → консольный (some, а не every: достаточно одной
 * команды внутри батча, чтобы весь вызов подпадал под файрвол консоли).
 */
export function isConsoleCall(call: EffectiveCall): boolean {
  return effectiveCalls(call).some(inner => isConsoleTool(inner.name))
}

export { ROUTER_DIRECT_BUDGET_TOKENS, ROUTER_DIRECT_BUDGET_CALLS } from "../defaults/agent-limits"

export interface RouterDirectBudget {
  tokens: number
  calls: number
}

export function routerDirectBudget(
  records: ReadonlyArray<{ name: string; args?: string; result?: string; isError?: boolean }>,
): RouterDirectBudget {
  return records.reduce(
    (acc, record) => {
      if (record.isError) return acc
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(record.args || "{}")
      } catch {
        /* пустые/битые аргументы — не чтение */
      }
      const call = { name: record.name, arguments: args }
      if (isMetaCall(call)) return acc
      // Правки файлов не считаются (не «сырой вывод в окно»), делегирование
      // (delegate/delegate_explore) — не read-only и не консоль — не считается.
      if (!isReadOnlyCall(call) && !isConsoleCall(call)) return acc
      return { tokens: acc.tokens + estimateTextTokens(record.result ?? ""), calls: acc.calls + 1 }
    },
    { tokens: 0, calls: 0 },
  )
}

/* ------------------------------------------------------------------------- *
 * ТЗ-АРХ-2 (§3.4): классификация подтверждений и нормализация аргументов
 * (перенесено из session.ts — домен классификации вызовов).
 * ------------------------------------------------------------------------- */
  /** Нужно ли подтверждение вызова при данном режиме. */
export function needsToolConfirm(chat: AgentChat, mode: ConfirmMode, call: ToolCall, description: string | undefined, withinBoundaries?: (name: string, args: Record<string, unknown>, description?: string) => boolean): boolean {
    if (mode === "auto") return false
    if (chat.alwaysAllowedTools?.includes(call.name)) return false
    // ТЗ-АРХ-4-АУДИТ (P0-02): режим «Добиваться окончания» БОЛЬШЕ НЕ отключает
    // подтверждения. Раньше живой persistMode гасил карточки даже при
    // confirmMode=all/dangerous — «продолжать до конца» подменялось согласием
    // на любые изменения, на которое пользователь решения не давал. Persist —
    // про продолжение ЯВНОЙ цели, а не про расширение прав: confirmMode,
    // границы путей/сайтов и список разрушительных команд — независимые
    // барьеры (аудит: ограничения путей не равны согласию на изменение внутри
    // них). Карточка ставит ход на паузу — как и Stop, это честная остановка.
    // Вызов в границах разрешённых директорий и сайтов — подтверждение не
    // показываем: хаб на исполнении прогоняет ту же пару guard-проверок и
    // жёстко блокирует нарушения. Exec-инструменты withinBoundaries не
    // пропускает.
    if (withinBoundaries?.(call.name, call.arguments ?? {}, description)) return false
    if (mode === "all") return true
    return effectiveCalls(call).some(inner=>!!classifyWriteCall(inner.name,inner.arguments) || isDangerousTool(inner.name, inner.name===call.name ? description : undefined))
  }

  export function argsForToolCall(
    call: ToolCall,
    poolMode: PoolMode,
    endpoint?: { providerId: string; model: string },
    /** ARCH6: флаг экономии для делегированной задачи (policy.context.delegateEconomy). */
    delegateEconomy?: boolean,
  ): Record<string, unknown> {
    let args = call.arguments ?? {}
    // Автопочинка navigate-вызовов: путь ФС → file://-URL (POSIX, Windows-диск,
    // UNC). Без неё Chrome висит на голом пути до 60-секундного таймаута MCP.
    // Правка, как и agent_router ниже, идёт ТОЛЬКО в хаб — карточка вызова в UI
    // показывает аргументы модели как есть.
    if (isBrowserNavigateTool(call.name) && typeof args.url === "string") {
      const fixed = fsPathToFileUrl(args.url)
      if (fixed) args = { ...args, url: fixed }
    }
    // ТЗ-5 (c13, C12-7): делегирование распознаётся и через обёртку
    // call_tool({name:"delegate", ...}) — раньше внешний call.name === "call_tool"
    // не попадал в DELEGATE_TOOL_ALIASES и хаб-поля не доклеивались. Для
    // обёртки поля кладутся в НАРЕЗКУ АРГУМЕНТОВ ВНУТРЕННЕГО вызова: диспетчер
    // call_tool исполняет внутренний инструмент именно с ними.
    const delegation = isDelegationCall(call)
    if (delegation && delegateEconomy !== undefined) args = withDelegationField(args, "agent_token_economy", delegateEconomy)
    if (poolMode !== "router" || !delegation) return args
    // agent_endpoint — модель, на которой работает САМ агент. Пулы могут
    // пересекаться по составу, и без этой подсказки ротация выбирала бы для
    // подзадачи ту же модель, которая её и раздала (наблюдалось вживую).
    args = withDelegationField(args, "agent_router", true)
    return endpoint
      ? withDelegationField(args, "agent_endpoint", { providerId: endpoint.providerId, model: endpoint.model })
      : args
  }

