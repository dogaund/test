/** Shared by request assembly and the composition editor; no extra LLM request. */
import { effectiveCalls } from '../effective-calls'
const DELEGATE_TOOL_NAME = 'delegate'
export const DELEGATE_TOOL_ALIASES = new Set(['delegate', 'hub__delegate', 'delegate_explore', 'hub__delegate_explore'])
export const DELEGATION_PROMPT =
  'Ты работаешь оркестратором. Разведку кода (обход файлов, поиск «как устроено X и где это правится») ' +
  `делай одним вызовом ${'delegate_explore'}: read-only субагент прочтёт своим окном и вернёт компактную выжимку ` +
  'со ссылками путь:строка — твоё окно остаётся для плана и правок. Это касается и разведки из 3+ файлов: ' +
  'не читай их по одному сам, пока вопрос не станет точечным. ' +
  'Прямые чтения и команды у тебя ограничены бюджетом хода (сырой вывод распухает твоё окно): после его ' +
  'исчерпания файрвол отклонит вызов. Получив отказ — не повторяй прямой вызов и не обходи его через консоль ' +
  '(консоль считается в тот же бюджет): разведку отдай delegate_explore, а команды, тесты, сборки и объёмную ' +
  `рутину (массовые однотипные правки, сбор данных инструментами) — воркерам через ${DELEGATE_TOOL_NAME}: ` +
  'ставь задачу с явным описанием и нужными инструментами в tools. ' +
  'Одиночные точечные правки делай сам — делегировать их дороже, чем выполнить. ' +
  'Как только собранного достаточно для ответа — завершай ход: не добывай факты «про запас».'

export function isDelegationTool(name: string): boolean {
  return DELEGATE_TOOL_ALIASES.has(name) || name === 'task_status' || name === 'hub__task_status'
}

/**
 * ТЗ-5 (c13, C12-7 аудита): делегирование с учётом ОБЁРТОК. Вызов
 * call_tool({ name: "delegate_explore", ... }) — тоже делегирование: раньше
 * внешний call.name === "call_tool" не попадал в DELEGATE_TOOL_ALIASES, из-за
 * чего argsForCall терял agent_router/agent_endpoint, fail-open не открывался
 * при ошибке воркера, а режим worker не блокировал вызов.
 */
export function isDelegationCall(call: { name: string; arguments?: Record<string, unknown> | string }): boolean {
  if (isDelegationTool(call.name)) return true
  const inner = effectiveCalls({ name: call.name, arguments: call.arguments ?? {} })
  return inner.length > 0 && inner.some(candidate => isDelegationTool(candidate.name) && candidate.name !== call.name)
}

/**
 * ТЗ-5 (S5-hard): последний вызов инструментов делегирования завершился ошибкой?
 *
 * Fail-open файрвола прямых чтений: если воркеры/разведка недоступны (последняя
 * попытка делегирования упала), блокировать оркестратору чтения нельзя — читать
 * больше некому, ход замрёт. Смотрим только на записи делегирования, прямые
 * чтения между ними ничего не меняют.
 *
 * ТЗ-5 (c13, C12-7): (1) записи разворачиваются через effectiveCalls —
 * делегирование через обёртку call_tool тоже считается; (2) провал ВСПОМНИЛСЯ
 * через hub__task_status (статус failed/escalated/cancelled в тексте отчёта
 * при успешном самом вызове опроса) — тоже открывает файрвол: воркер упал,
 * читать снова некому.
 */
export function lastDelegateRecordFailed(records: ReadonlyArray<{ name: string; args?: string; result?: string; isError?: boolean }>): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]
    let args: Record<string, unknown> = {}
    try { args = JSON.parse(record.args || '{}') } catch { /* битые аргументы — не делегирование */ }
    const names = [record.name, ...effectiveCalls({ name: record.name, arguments: args }).map(call => call.name)]
    const isTaskStatus = names.some(name => name === 'task_status' || name === 'hub__task_status')
    // task_status — позднейшее знание о судьбе задачи. Статус "failed" менеджер
    // уже помечает isError; escalated/cancelled приходят с isError=false, хотя
    // воркер не справился — файрволу пора открыться. Паттерн строго по JSON-полю
    // статуса, чтобы «failed: 0» в summary не давал ложного срабатывания.
    if (isTaskStatus && !record.isError && /"status"\s*:\s*"(?:failed|escalated|cancelled)"/i.test(record.result ?? '')) return true
    if (names.some(name => isDelegationTool(name))) return record.isError === true
  }
  return false
}
