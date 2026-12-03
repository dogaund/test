/**
 * ARCH7 7.3 (§2.4): заметка о состоянии задачи роли subagent — внешняя память,
 * которую ContextEngine подмешивает эфемерным <state> к каждому запросу
 * воркера (бывшая «ступень 0» лестницы К1, delegate/context-manager.ts).
 *
 * Снимок состояния, а не журнал: важна актуальность полей, а не порядок.
 * Владение полями (read-all / write-own, field-level merge):
 *  - детерминированный скрипт: `goal`, `filesChanged`, `toolsUsed`,
 *    `iterations`, `errors`;
 *  - LLM (служебный вызов выжимки): `decisions`, `currentStep`, `openQuestions`.
 * Поля не пересекаются, поэтому конфликт записи невозможен по построению.
 *
 * Потолки списков и бюджеты — строка профиля CONTEXT_TABLE.worker.note.
 */
import { classifyWriteCall } from "../../delegate/file-edits"
import { estimateTextTokens, prefixWithinTokens } from "../token-estimate"
import { CONTEXT_TABLE } from "./policy/table"

export interface TaskStateNote {
  /** Скрипт: первое сообщение пользователя (цель задачи). */
  goal: string
  /** Скрипт: из фактических вызовов write/edit-инструментов. */
  filesChanged: string[]
  /** Скрипт: имена вызванных инструментов. */
  toolsUsed: string[]
  /** Скрипт: число итераций. */
  iterations: number
  /** Скрипт: ошибки из журнала worker. */
  errors: string[]
  /** LLM: принятые решения (скользящее окно последних M + свёртка старых). */
  decisions: string[]
  /** LLM: текущий шаг. */
  currentStep: string
  /** LLM: незакрытые вопросы. */
  openQuestions: string[]
}

export function createNote(goal: string): TaskStateNote {
  return { goal, filesChanged: [], toolsUsed: [], iterations: 0, errors: [], decisions: [], currentStep: "", openQuestions: [] }
}

/** Дедуплицирующее добавление с потолком: при переполнении уходит СТАРЕЙШЕЕ значение. */
function pushUnique(list: string[], value: string, cap: number): void {
  const v = value.trim()
  if (!v) return
  if (list.includes(v)) return
  list.push(v)
  if (list.length > cap) list.splice(0, list.length - cap)
}

/**
 * Детерминированное обновление скелета по факту вызова инструмента. Работает
 * всегда и не зависит от дисциплины модели: слабые модели добровольный
 * memory-tool игнорируют, поэтому факты ведёт скрипт.
 */
export function noteRecordToolCall(
  note: TaskStateNote,
  toolName: string,
  args: Record<string, unknown> | undefined,
  isError: boolean,
  errorText?: string,
): void {
  const caps = CONTEXT_TABLE.worker.note
  pushUnique(note.toolsUsed, toolName, caps.toolsUsed)
  // ДЕ25: детектор write-вызовов — общий с baseline-снапшотами (file-edits.ts).
  const target = classifyWriteCall(toolName, args)
  if (target && !isError) for (const file of target.paths) pushUnique(note.filesChanged, file, caps.filesChanged)
  if (isError && errorText) pushUnique(note.errors, `${toolName}: ${errorText}`, caps.errors)
}

/** Семантические поля, которые вправе писать ТОЛЬКО LLM. */
export interface NoteSemanticPatch {
  decisions?: unknown
  currentStep?: unknown
  openQuestions?: unknown
}

/**
 * Мерж ответа служебного LLM-вызова: берутся ТОЛЬКО семантические поля;
 * детерминированные поля из ответа модели отбрасываются.
 */
export function mergeNoteFromLlm(note: TaskStateNote, patch: NoteSemanticPatch): void {
  if (Array.isArray(patch.decisions)) {
    const incoming = patch.decisions.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
    if (incoming.length > 0) {
      note.decisions = incoming.map((d) => d.trim())
      foldDecisions(note)
    }
  }
  if (typeof patch.currentStep === "string" && patch.currentStep.trim()) {
    note.currentStep = patch.currentStep.trim()
  }
  if (Array.isArray(patch.openQuestions)) {
    note.openQuestions = patch.openQuestions
      .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
      .map((q) => q.trim())
      .slice(-CONTEXT_TABLE.worker.note.openQuestions)
  }
}

/** Скользящее окно решений: последние decisionsKeep дословно, старые — одна строка-свёртка. */
function foldDecisions(note: TaskStateNote): void {
  const { decisionsKeep, decisionsFoldChars } = CONTEXT_TABLE.worker.note
  if (note.decisions.length <= decisionsKeep) return
  const head = note.decisions.slice(0, note.decisions.length - decisionsKeep)
  const tail = note.decisions.slice(-decisionsKeep)
  // Первые слова каждого решения — категории («заменил X», «выбрал Y») важнее хвостов.
  const perDecision = Math.max(20, Math.floor(decisionsFoldChars / Math.max(1, head.length)))
  const folded = head.map(d => { const t = d.trim(); return t.length > perDecision ? `${t.slice(0, perDecision)}…` : t }).join(" | ")
  note.decisions = [`[ранее принято решений: ${head.length} (свёртка): ${folded}]`, ...tail]
}

/**
 * Сериализация заметки по фиксированному шаблону с жёстким бюджетом токенов.
 * Подмешивается после ЛЮБОГО сжатия — это делает цену компрессии почти нулевой.
 */
export function renderNoteWithPaths(note: TaskStateNote, budgetTokens: number): { text: string; paths: string[] } {
  const tokenBudget = Math.max(0, Math.floor(budgetTokens))
  const reserve = note.filesChanged.length ? estimateTextTokens(`\n… и ещё ${note.filesChanged.length} файлов`) : 0
  const lines = ["[СОСТОЯНИЕ ЗАДАЧИ — внешняя память, обновляется автоматически]"]
  const paths: string[] = []
  const append = (line: string) => { if (estimateTextTokens(lines.join("\n")) + estimateTextTokens(line) + 1 + reserve > tokenBudget) return false; lines.push(line); return true }
  const goalBudget = Math.max(0, Math.floor((tokenBudget - reserve - estimateTextTokens(lines[0])) / 3))
  append(`Цель: ${prefixWithinTokens(note.goal, goalBudget)}`)
  append(`Текущий шаг: ${prefixWithinTokens(note.currentStep || "(не задан)", goalBudget)}`)
  append(`Итераций: ${note.iterations}`)
  if (note.filesChanged.length) {
    append("Изменённые файлы:")
    for (const file of note.filesChanged) { if (!append(`  - ${file}`)) break; paths.push(file) }
    if (paths.length < note.filesChanged.length) lines.push(`… и ещё ${note.filesChanged.length - paths.length} файлов`)
  }
  for (const line of [
    ...note.decisions.map(value => `Решение: ${value}`), ...note.openQuestions.map(value => `Вопрос: ${value}`),
    ...(note.toolsUsed.length ? [`Использованные инструменты: ${note.toolsUsed.join(", ")}`] : []), ...note.errors.map(value => `Ошибка: ${value}`),
  ]) if (!append(line)) break
  return { text: lines.join("\n"), paths }
}

/**
 * Эфемерный <state> заметки: только когда в ней есть что-то кроме цели;
 * ≤ stateShare входного лимита окна и ≤ stateMax токенов.
 */
export function noteStateText(note: TaskStateNote | null, inputLimit: () => number): string | undefined {
  if (!note || !(note.filesChanged.length || note.errors.length || note.decisions.length || note.currentStep)) return undefined
  const { stateShare, stateMax, stateFrame } = CONTEXT_TABLE.worker.note
  const limit = Math.min(stateMax, stateShare * inputLimit())
  return `<state>\n${renderNoteWithPaths(note, Math.max(0, limit - stateFrame)).text}\n</state>`
}
