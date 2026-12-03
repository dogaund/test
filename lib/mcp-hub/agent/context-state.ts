import path from 'node:path'
import type { AgentChat, ToolCallRecord } from './types'
import { classifyWriteCall } from '../delegate/file-edits'
import { effectiveCalls } from '../effective-calls'
import { estimateTextTokens, prefixWithinTokens } from './token-estimate'

export interface StateDetails { limit?: number; stale?: string[]; compaction?: string; currentPlanStep?: string; goalInTail?: boolean; economyGoal?: { text: string; messageId?: string }; notes?: string; attachments?: string[]; /** ТЗ-5 (S5): мягкое напоминание оркестратору ROUTER делегировать разведку воркерам. */ delegateHint?: boolean; /** ТЗ-5 (S5-hard, решение владельца 17.11.2026): напоминание в формулировке жёсткого файрвола — прямые чтения дальше ОТКЛОНЯЮТСЯ. */ delegateFirewall?: boolean; /** ТЗ-5 (c13, C12-4 аудита): предупреждение о бюджете хода — эфемерно, без синтетического role:"user" посреди цикла инструментов. */ budgetNote?: string; /** ТЗ-5 (c13, C12-4 аудита): марафонское напоминание о достаточности — там же. */ marathonNote?: string; /** c14 (аудит c13, дефект 4): подсказка loop-guard о затянувшемся ходе — туда же (раньше сырой role:"user" после батча инструментов сдвигал turnAnchor и ломал порядок tool-результатов). */ longTurnNote?: string; /** ТЗ-АРХ-2 (P1 / B-08b): перехват Надзирателя (пул ROUTER) — однострочная пометка в <state>, системный промпт не меняется (кэш префикса цел). */ takeoverNote?: string; /** ТЗ-АРХ-2 (§4.2): компактный реестр уже прочитанных в этом ходе файлов после компакции/фазового чекпоинта — чтобы модель не перечитывала изученное (~25–40 токенов, живёт только в эфемерном <state>). */ readFilesAfterCompaction?: string[]; /** ARCH7 §2.6 (этап 7.6): вывод хука SessionStart:compact — ключевой контекст после компакции. */ compactionContext?: string; /** ARCH7 §4.3 (этап 7.6, X3): карта репозитория в начале задачи. */ repoMap?: string }
export function currentContextState(chat: AgentChat, records: ToolCallRecord[], directory: string, goalSource?: string, details: StateDetails = {}): string {
  const changed = new Map<string, string>()
  for (const record of records) {
    if (record.isError) continue
    let args: Record<string, unknown>
    try { args = JSON.parse(record.args) } catch { continue }
    // ТЗ-4 (аудит c6, N-04): обёртки call_tool/batch_call разворачиваются —
    // правки, сделанные через них, тоже попадают в «Изменено в этом ходе»
    // (как и пути apply_patch из заголовков патча через classifyWriteCall).
    for (const inner of effectiveCalls({ name: record.name, arguments: args })) {
      for (const file of classifyWriteCall(inner.name, inner.arguments)?.paths ?? []) {
        const relative = path.relative(directory, path.resolve(directory, file)).replaceAll('\\', '/')
        const added = record.fileDiff?.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).length ?? 0
        const removed = record.fileDiff?.split('\n').filter(line => line.startsWith('-') && !line.startsWith('---')).length ?? 0
        changed.set(relative, `${relative}${record.fileDiff ? ` (+${added}/−${removed})` : ''}`)
      }
    }
  }
  const fields: string[] = []
  if (chat.tasks?.length) fields.push(`Задачи: ${chat.tasks.map((task, index) => typeof task === 'string' ? `[ ] ${index + 1}. ${task}` : `${task.status === 'done' ? '[x]' : task.status === 'in-progress' ? '[>]' : '[ ]'} ${index + 1}. ${task.text}`).join(' / ')}`)
  const limit = Math.max(0, Math.min(1500, .01 * (details.limit ?? 150000)))
  const notes = details.notes?.trim()
  if (notes) fields.push(`Заметки: ${prefixWithinTokens(notes, Math.min(800, Math.floor(limit / 2)))}`)
  if (details.currentPlanStep) fields.push(`Текущий шаг: ${details.currentPlanStep.split('\n').slice(0, 3).join(' ')}`)
  const files = [...changed.values()]
  if (files.length) fields.push(`Изменено в этом ходе: ${files.slice(0, 30).join(', ')}${files.length > 30 ? `; и ещё ${files.length - 30}` : ''}`)
  // c14 (V2, фаза A «Tombstone Ledger»): устаревшие чтения остаются в истории
  // байт-в-байт (кэш-хит префикса), но <state> обязан запрещать использовать
  // их номера строк для патчей — файл изменился, сдвиги неизвестны. Дешёвый
  // эфемерный тумбстоун (~30 токенов в хвосте) вместо перезаписи префикса.
  if (details.stale?.length) fields.push(`Устарели после чтения (файлы изменены ПОСЛЕ этих чтений): ${details.stale.join(', ')}. Номера строк и содержимое из этих чтений НЕ используй для правок — перечитай актуальный фрагмент перед патчем`)
  // ТЗ-5 (S5 аудита): «контекстный файрвол» ROUTER — оркестратор с дорогим
  // окном не должен сам гонять гигабайты сырых чтений. После крупного объёма
  // прямых чтений — мягкое напоминание делегировать обход дешёвым воркерам.
  // ТЗ-5 (S5-hard, решение владельца 17.11.2026): файрвол включён по
  // умолчанию — напоминание предупреждает, что дальше прямые чтения
  // ОТКЛОНЯЮТСЯ (модель знает о блокировке ДО вызова, а не после).
  // c12: бюджет и файрвол покрывают и консоль (run_command) — обход «читать
  // через cat» закрыт, предупреждение говорит об этом заранее.
  if (details.delegateHint) fields.push(details.delegateFirewall
    ? 'Разведка прямыми чтениями и командами превысила бюджет хода: дальнейшие прямые обходы/поиски/чтения файлов и команды (run_command) ОТКЛОНЯЮТСЯ файрволом — разведку отдавай read-only субагенту (delegate_explore, вернёт выжимку со ссылками путь:строка), команды, тесты и объёмные правки — воркерам (hub__delegate); правки файлов (apply_patch/write) не ограничены'
    : 'Разведка прямыми чтениями и командами уже крупная: дальнейшие обходы/поиски по файлам отдай read-only субагенту (delegate_explore) — вернёт компактную выжимку со ссылками путь:строка; команды, тесты и объёмные правки — воркерам (hub__delegate)')
  if (details.attachments?.length) fields.push(`Вложения до сжатия (перечитай при необходимости): ${details.attachments.slice(0, 10).join(', ')}`)
  if (details.compaction) fields.push(`Сжато: ${details.compaction}`)
  // ТЗ-5 (c13, C12-4): служебные уведомления о бюджете/марафоне едут в
  // эфемерном <state> (приклеивается к последнему tool-результату во всех
  // протоколах, appendEphemeralState), а не синтетическим role:"user"
  // посреди цикла инструментов — тот рвал reasoning-цепочку (регресс N-04),
  // уничтожал protocolMessages (role:"user" без toolName) и сбивал
  // summaryEligible/currentUser.
  if (details.budgetNote) fields.push(details.budgetNote)
  if (details.marathonNote) fields.push(details.marathonNote)
  if (details.longTurnNote) fields.push(details.longTurnNote)
  // ТЗ-АРХ-2 (P1 / B-08b): пометка о перехвате Надзирателем — эфемерно,
  // системный промпт и префикс истории не трогаются.
  if (details.takeoverNote) fields.push(details.takeoverNote)
  // ТЗ-АРХ-2 (§4.2): после компакции/фазовой границы старые чтения свёрнуты
  // в сводку — компактный реестр изученных (и не устаревших) файлов убирает
  // типовые перечитывания 3–5 файлов (~25–40 токенов против 1.5–8k на
  // повторные чтения). Префикс истории не меняется — кэш цел.
  if (details.readFilesAfterCompaction?.length) {
    fields.push(
      `Уже изучены в этом ходе (не перечитывай без правки; для деталей используй recall): ${details.readFilesAfterCompaction.slice(0, 15).join(', ')}`,
    )
  }
  // ARCH7 §2.6 (7.6): хук SessionStart:compact — ключевой контекст после компакции.
  if (details.compactionContext) fields.push(`Контекст после сжатия (хук проекта SessionStart:compact): ${details.compactionContext}`)
  // ARCH7 §4.3 (7.6, X3): карта репозитория — последним полем (при нехватке бюджета <state> режется первой).
  if (details.repoMap) fields.push(`Карта репозитория (персонализированный PageRank по кодовому индексу):\n${details.repoMap}`)
  if (!fields.length) return ''
  // c16 (аудит c15, P0-2): авто-пинок PERSIST_KICK — не задание пользователя:
  // иначе «Цель:» в <state> показывала текст пинка вместо настоящего ТЗ.
  const request = chat.messages?.findLast(message => message.role === 'user' && !message.autoKick)
  const fallback = request?.role === 'user' ? undefined : details.economyGoal
  const goalText = request?.role === 'user' ? request.text.replace(/\s+/g, ' ').slice(0, 240) : fallback ? fallback.text.replace(/\s+/g, ' ').slice(0, 240) : 'последний запрос пользователя'
  const goalMessage = fallback ? fallback.messageId ?? goalSource : goalSource
  const goal = details.goalInTail ? '' : `Цель: ${goalText}${goalMessage ? ` [msg:${goalMessage}]` : ''}`
  const render = () => `<state>\n${goal}\n${fields.join('\n')}\n</state>`
  while (fields.length && estimateTextTokens(render()) > limit) {
    const last = fields.at(-1)!
    if (last.length > 120) fields[fields.length - 1] = last.slice(0, Math.floor(last.length * .65)) + '…'
    else fields.pop()
  }
  return fields.length && estimateTextTokens(render()) <= limit ? render() : ''
}
const STATE_REMINDER_PREFIX = '[Напоминание системы о состоянии, не новый запрос пользователя]'

/**
 * ТЗ-4 (аудит c6, N-04): эфемерный <state> доставляется во ВСЕХ протоколах с
 * префиксом STATE_REMINDER_PREFIX и БЕЗ синтетического role:"user" посреди
 * цикла инструментов.
 *
 * ТЗ-АРХ-1 (Столп 2, §3.5.8 — фикс B-04, кэш-безопасная доставка):
 *  - Responses API: ОТДЕЛЬНЫЙ trailing-элемент { role: 'developer', content:
 *    [{ type: 'input_text', text }] } в конце body.input — предыдущий
 *    function_call_output остаётся БАЙТ-В-БАЙТ неизменным на следующем
 *    шаге → префикс Prompt Cache не перезаписывается на каждой итерации
 *    (прежняя приклейка к output меняла его на шаге N и откатывала на N+1,
 *    сбрасывая кэш от точки последнего tool-результата);
 *  - Anthropic Messages: отдельным text-блоком в ПОСЛЕДНЕМ user-сообщении
 *    (tool_result-ход и так роль user) — цепочка assistant(tool_use) →
 *    user(tool_result + state) → assistant сохраняет interleaved thinking
 *    (работает корректно — сохранено);
 *  - Chat Completions: отдельный trailing { role: 'system' } для
 *    провайдеров с поддержкой mid-conversation system (автоматический
 *    кэш: OpenAI/DeepSeek/Groq/OpenRouter); fallback на приклейку к
 *    role:'tool' — только для строгих провайдеров
 *    (opts.supportsMidConversationSystem, §3.5.8).
 * Сохранённые сообщения сессии не мутируются: меняется только копия тела
 * запроса, что сохраняет префикс и кэш всех предыдущих шагей.
 */
export function appendEphemeralState(body: Record<string, unknown>, state: string | undefined, protocol: string, opts?: { supportsMidConversationSystem?: boolean }): void {
  if (!state) return
  if (Array.isArray(body.input)) {
    // Responses API: trailing developer-элемент. Кэш-безопасно: всё
    // содержимое body.input остаётся байт-в-байт как на предыдущем шаге.
    const input = body.input as Array<Record<string, unknown>>
    body.input = [...input, { role: 'developer', content: [{ type: 'input_text', text: `${STATE_REMINDER_PREFIX}\n${state}` }] }]
    return
  }
  const messages = body.messages as Array<Record<string, unknown>> | undefined
  if (!messages) return
  const last = messages.at(-1)
  if (protocol === 'anthropic') {
    if (last?.role === 'user') {
      const content = Array.isArray(last.content) ? last.content : [{ type: 'text', text: last.content }]
      body.messages = [...messages.slice(0, -1), { ...last, content: [...content, { type: 'text', text: `${STATE_REMINDER_PREFIX}\n${state}` }] }]
    } else {
      body.messages = [...messages, { role: 'user', content: [{ type: 'text', text: `${STATE_REMINDER_PREFIX}\n${state}` }] }]
    }
    return
  }
  // Chat Completions, провайдер поддерживает mid-conversation system
  // (автоматический кэш): trailing system-сообщение — кэш-безопасно.
  if (opts?.supportsMidConversationSystem && last?.role !== 'system') {
    body.messages = [...messages, { role: 'system', content: `${STATE_REMINDER_PREFIX}\n${state}` }]
    return
  }
  // Fallback (строгие провайдеры): хвост — tool-результат → приклеиваем к
  // нему, не рвём ход. Сознательно: HTTP 400 «unknown role» хуже мягкой
  // перезаписи кэша от последнего tool-результата.
  if (last?.role === 'tool') {
    const content = typeof last.content === 'string' ? last.content : Array.isArray(last.content) ? last.content : String(last.content ?? '')
    body.messages = [...messages.slice(0, -1), { ...last, content: typeof content === 'string' ? `${content}\n\n${STATE_REMINDER_PREFIX}\n${state}` : [...content, { type: 'text', text: `${STATE_REMINDER_PREFIX}\n${state}` }] }]
    return
  }
  body.messages = [...messages, { role: 'user', content: `${STATE_REMINDER_PREFIX}\n${state}` }]
}
