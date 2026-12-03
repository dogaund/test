import type { ToolDef } from "../../protocol"

/* ARCH5 §3.5: определения сессионных инструментов хода (tasks__*, ask_user,
 * recovery__resolve) и их чистые разборщики — вынесены из session-utils.ts
 * (бюджет ≤ 600 строк); session-utils реэкспортирует их для совместимости. */

/**
 * Встроенные инструменты живого списка задач. Обрабатываются локально в цикле
 * (не уходят в хаб), никогда не требуют подтверждения: меняют только состояние
 * панели «Задача N из M», не файлы. Панель в UI питается SSE-событием "tasks".
 */
export const TASK_TOOL_DEFS: ToolDef[] = [
  {
    name: "tasks__set",
    description:
      'Задать список задач текущей работы (3-7 крупных шагов). Первый шаг станет «в работе», остальные — «в очереди». Вызывай в начале многошаговой работы; для простых ответов не нужен. tasks — массив строк, например: tasks: ["Прочитать файл X", "Исправить функцию Y", "Добавить тест Z"].',
    inputSchema: {
      type: "object",
      properties: {
        tasks: { type: "array", items: { type: "string" }, description: "Формулировки шагов по порядку — массив строк, например [\"шаг 1\", \"шаг 2\"]" },
      },
      required: ["tasks"],
    },
  },
  {
    name: "tasks__advance",
    description:
      "Отметить текущую задачу закрытой и перейти к следующей. Вызывай каждый раз, когда крупный шаг из tasks__set завершён — в том числе если шаг оказался невозможен (файла нет, доступа нет): закрой его и иди дальше. Список нельзя оставлять незакрытым перед финальным ответом.",
    inputSchema: { type: "object", properties: {} },
  },
]

export const RECOVERY_NOTE_AFTER = 3
export const RECOVERY_STOP_AFTER = 5

/** Подсказка с готовыми runId/callId с 3-го отказа и остановка хода на 5-м. Д2: добавляет готовый evidenceCallId последнего успешного чтения хода. */
export function recoveryRefusalNote(refusals: number, pending: Array<{ runId: string; callId: string }>, evidenceCallId?: string): { note: string; stop: boolean } {
  if (refusals >= RECOVERY_STOP_AFTER) return { note: "", stop: true }
  if (refusals < RECOVERY_NOTE_AFTER || !pending.length) return { note: "", stop: false }
  const first = pending[0]
  const evidence = evidenceCallId
    ? `evidenceCallId="${evidenceCallId}" (callId последнего успешного чтения этого хода)`
    : "evidenceCallId — callId успешного вызова чтения (сначала прочитай целевой файл инструментом чтения и укажи callId этого вызова)"
  return { note: `\nПодсказка: вызови recovery__resolve с runId="${first.runId}", callId="${first.callId}", outcome ("completed" или "not_performed"), explanation и ${evidence}.`, stop: false }
}

/* Д3 (P1): толерантный разбор аргумента tasks (модель регулярно передаёт
 * строку вместо массива): массив строк; JSON-строку с массивом; строки, где
 * каждая строка — JSON-массив или отдельная формулировка. Вложенные массивы
 * и объекты {text/task} разворачиваются. Возвращает формулировки и описание
 * полученного типа — для диагностичного отказа. */
export function parseTasksArg(raw: unknown): { texts: string[]; received: string } {
  const flatten = (arr: unknown[]): string[] => {
    const out: string[] = []
    for (const item of arr) {
      if (Array.isArray(item)) out.push(...flatten(item))
      else if (typeof item === "string") { const s = item.trim(); if (s) out.push(s) }
      else if (typeof item === "number" || typeof item === "boolean") out.push(String(item))
      else if (item && typeof item === "object") {
        const o = item as Record<string, unknown>
        const t = typeof o.text === "string" ? o.text : typeof o.task === "string" ? o.task : ""
        if (t.trim()) out.push(t.trim())
      }
    }
    return out
  }
  if (Array.isArray(raw)) return { texts: flatten(raw), received: "массив" }
  if (typeof raw === "string") {
    const s = raw.trim()
    if (!s) return { texts: [], received: "пустая строка" }
    try {
      const parsed: unknown = JSON.parse(s)
      if (Array.isArray(parsed)) return { texts: flatten(parsed), received: "JSON-строка с массивом" }
      if (typeof parsed === "string" && parsed.trim()) return { texts: [parsed.trim()], received: "JSON-строка" }
    } catch { /* не JSON — пробуем построчно ниже */ }
    const lines: string[] = []
    for (const line of s.split(/\r?\n/)) {
      const t = line.trim()
      if (!t) continue
      try {
        const parsed: unknown = JSON.parse(t)
        if (Array.isArray(parsed)) lines.push(...flatten(parsed))
        else if (typeof parsed === "string" && parsed.trim()) lines.push(parsed.trim())
        else lines.push(t)
      } catch { lines.push(t) }
    }
    if (lines.length) return { texts: lines, received: "строка с переносами строк" }
    return { texts: [], received: "строка" }
  }
  if (raw === undefined) return { texts: [], received: "undefined (аргумент отсутствует)" }
  if (raw === null) return { texts: [], received: "null" }
  return { texts: [], received: typeof raw === "object" ? "объект" : typeof raw }
}

export const RECOVERY_TOOL: ToolDef = {
  name: "recovery__resolve",
  description: "Зафиксировать проверку прерванного действия. Сначала прочитай фактическое состояние целевого файла/объекта инструментом чтения. evidenceCallId — callId УСПЕШНОГО вызова чтения из текущего хода (не callId самого прерванного действия). completed: результат действия подтверждён, повтор запрещён. not_performed: достоверно подтверждено отсутствие эффекта, действие можно выполнить заново. Не делай вывод из таймаута, отсутствия ответа или своих предположений. Если результат установить нельзя, продолжай исследование; не вызывай этот инструмент.",
  inputSchema: {type:"object", properties:{runId:{type:"string"},callId:{type:"string"},outcome:{type:"string",enum:["completed","not_performed"]},evidenceCallId:{type:"string",description:"callId успешного вызова чтения из текущего хода"},explanation:{type:"string"}},required:["runId","callId","outcome","evidenceCallId","explanation"]}
}

/**
 * Встроенный инструмент «спросить пользователя»: ход приостанавливается (как
 * при confirm), в чате появляется карточка с вариантами ответа. В режиме
 * «Добиваться окончания» цикл отвечает за пользователя автоматически.
 */
export const ASK_USER_TOOL: ToolDef = {
  name: "ask_user",
  description:
    "Задать пользователю уточняющий вопрос и дождаться ответа (ход приостановится). " +
    "Используй, когда без решения пользователя продолжать нельзя: выбор варианта, недостающие данные, спорное решение. " +
    "Передай сам вопрос и 2-5 коротких вариантов ответа; пользователь может выбрать вариант или написать свой.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "Вопрос пользователю" },
      options: {
        type: "array",
        items: { type: "string" },
        description: "Предложенные варианты ответа (2-5 коротких формулировок)",
      },
    },
    required: ["question"],
  },
}

