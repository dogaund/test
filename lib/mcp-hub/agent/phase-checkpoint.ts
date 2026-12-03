import type { ChatMessage } from '../protocol'
import { classifyWriteCall } from "../delegate/file-edits"
import path from "node:path"
import type { AgentChat } from "./types"
import { sourceId } from './summary-selection'
import { estimateTextTokens } from './token-estimate'

/**
 * ТЗ-c22 (E-04): Phase Checkpoint + Edit Ledger — осознанная пересборка
 * контекста на ЕСТЕСТВЕННОЙ границе подзадач/фаз вместо дотягивания
 * 60–100k токенов отработанной разведки до аварийного переполнения.
 *
 * Двухскоростная модель памяти (физика Prompt Cache):
 *  - ВНУТРИ фазы история строго append-only (кэш префикса живёт 75–90%).
 *  - НА ГРАНИЦЕ фаз (все задачи закрыты + новое сообщение пользователя +
 *    контекст велик + окупаемость подтверждена) отработанная история
 *    заменяется ультракомпактной State Card + Edit Ledger (~1.5–3k токенов),
 *    с которой заново прогревается лёгкий кэшируемый префикс.
 *
 * Вытесненные сообщения архивируются вызывающим кодом (context-archive) по
 * стабильным sourceId — любой фрагмент доступен через recall.
 */

/** Порог окупаемости: Phase Checkpoint не запускается на маленьком контексте
 *  (cache-write новой фазы не окупится) и посреди активной правки. */
const PHASE_CHECKPOINT_MIN_TOKENS = 25_000
/** Доля окна модели, ниже которой пересборка не окупается. */
const PHASE_CHECKPOINT_MIN_WINDOW_SHARE = 0.35
/** ТЗ-АРХ-1 (B-01): потолок окна, участвующего в доле: на 1M-окнах доля не
 * должна задирать порог выше разумного абсолютного минимума. */
const PHASE_CHECKPOINT_WINDOW_SHARE_CAP = 200_000
/** Минимальное сжатие префикса (2.5× = экономия ≥ 60%). */
const PHASE_CHECKPOINT_MIN_COMPRESSION = 2.5

export interface PhaseCheckpointInput {
  /** Исходная цель пользователя (последнее user-сообщение до пересборки). */
  userGoal: string
  /** Активные ограничения/решения (из tasks/notes текущей фазы). */
  constraints: string[]
  /** Edit Ledger: файлы, правленные в фазе, — путь + смысл + правленые символы. */
  edits: Array<{ path: string; reason?: string; symbols?: Array<{ qualifiedName: string; startLine: number; endLine: number }> }>
  /** Проверенные факты: какие команды/тесты прошли. */
  verified: string[]
  /** Отброшенные гипотезы/файлы (не обходить повторно в новой фазе!). */
  discarded: string[]
  /** Открытые задачи следующей фазы. */
  openTasks: string[]
  /** Опциональное пояснение модели (инструмент phase_checkpoint). */
  summary?: string
  nextPhaseGoal?: string
}

export interface PhaseCheckpointDecision {
  /** Применять ли пересборку. */
  apply: boolean
  /** Причина отказа (диагностика/телеметрия). */
  reason?: 'below-threshold' | 'open-tasks' | 'not-profitable' | 'no-boundary'
}

/** Гейты автоматического триггера (E-04b): ВСЕ 4 условия одновременно. */
export function shouldPhaseCheckpoint(opts: {
  contextTokens: number
  windowTokens: number
  openTasks: number
  /** Логическая граница: все задачи фазы закрыты и ход завершился без ошибки. */
  phaseComplete: boolean
  /** Новое сообщение пользователя (новая подзадача). */
  newUserMessage: boolean
}): PhaseCheckpointDecision {
  if (!opts.phaseComplete) return { apply: false, reason: 'no-boundary' }
  if (opts.openTasks > 0) return { apply: false, reason: 'open-tasks' }
  if (!opts.newUserMessage) return { apply: false, reason: 'no-boundary' }
  // ТЗ-АРХ-1 (B-01, §3.5 инвариант 5): гейт порога на больших окнах —
  // MIN(max(25k, 0.35·min(window, 200k))). Раньше условие «ниже токенов И
  // ниже доли» пропускало пересборку уже на 25k в 1M-окне (преждевременный
  // сброс кэша ради карточки в 3k) — теперь нижняя планка растёт вместе с
  // окном, но не выше 0.35·200k = 70k (на 200k-окне гейт не молчит).
  const minTokens = Math.max(PHASE_CHECKPOINT_MIN_TOKENS, PHASE_CHECKPOINT_MIN_WINDOW_SHARE * Math.min(opts.windowTokens, PHASE_CHECKPOINT_WINDOW_SHARE_CAP))
  if (opts.contextTokens < minTokens) return { apply: false, reason: 'below-threshold' }
  // Оценка выгоды: State Card ≤ 3k токенов против полного префикса.
  const compression = opts.contextTokens / 3000
  if (compression < PHASE_CHECKPOINT_MIN_COMPRESSION) return { apply: false, reason: 'not-profitable' }
  return { apply: true }
}

/** Детерминированная сборка State Card + Edit Ledger (1.5–3k токенов).
 *  Без LLM: факты берутся из реальных правок/тестов/задач, а не со слов модели. */
export function buildStateCard(input: PhaseCheckpointInput): string {
  const sections: string[] = []
  sections.push('[PHASE CHECKPOINT — State Card предыдущей фазы. Полная история вытеснена в архив: любой фрагмент доступен через recall; структура файлов — code_outline/code_refs.]')
  sections.push(`Задача и инварианты:\n- Цель: ${input.userGoal.slice(0, 400)}${input.constraints.length ? `\n- Ограничения/решения: ${input.constraints.slice(0, 6).join('; ')}` : ''}${input.summary ? `\n- Итог фазы (от агента): ${input.summary.slice(0, 600)}` : ''}`)
  if (input.edits.length) {
    const ledger = input.edits.slice(0, 12).map(edit => {
      const symbols = edit.symbols?.length ? ` [${edit.symbols.slice(0, 4).map(s => `${s.qualifiedName} ${s.startLine}..${s.endLine}`).join(', ')}]` : ''
      return `- ${edit.path}${edit.reason ? ` — ${edit.reason}` : ''}${symbols}`
    })
    sections.push(`Edit Ledger (правленые файлы фазы):\n${ledger.join('\n')}`)
  }
  if (input.verified.length) sections.push(`Проверенные факты:\n${input.verified.slice(0, 8).map(f => `- ${f}`).join('\n')}`)
  if (input.discarded.length) sections.push(`Отброшенные ветки (НЕ проверять повторно):\n${input.discarded.slice(0, 8).map(d => `- ${d}`).join('\n')}`)
  sections.push(`Следующий шаг:${input.nextPhaseGoal ? ` ${input.nextPhaseGoal}` : ''}${input.openTasks.length ? `\n- Открытые задачи: ${input.openTasks.slice(0, 6).join('; ')}` : ' — по новому сообщению пользователя.'}`)
  return sections.join('\n\n')
}

/** Применение чекпоинта: новая история = [system, State Card + lastUser],
 *  вытесненные сообщения возвращаются вызывающему для архивации
 *  (recall). Системный промпт не мутируется — только сборка нового
 *  массива (Prompt Cache новой фазы прогревается с нуля осознанно).
 *
 *  Аудит c22 (P0-2): сохраняется ПОСЛЕДНЕЕ живое user-сообщение (новая
 *  подзадача), а не первое — раньше агент «забывал» свежую инструкцию и
 *  принимался за самую первую задачу чата. State Card и новое сообщение
 *  объединяются в ОДНО user-сообщение: два user подряд дают HTTP 400 на
 *  Anthropic/Mistral. */
export function applyPhaseCheckpoint(messages: ChatMessage[], stateCard: string): { messages: ChatMessage[]; evicted: ChatMessage[] } {
  const system = messages.find(message => message.role === 'system')
  const lastUser = messages.findLast(message => message.role === 'user' && !message.economyAutoKick && !message.economyState)
  const kept: ChatMessage[] = []
  if (system) kept.push(system)
  if (lastUser) {
    const userText = typeof lastUser.content === 'string' ? lastUser.content.trim() : ''
    const merged = userText
      ? `${stateCard}\n\n[Новое сообщение пользователя — задача следующей фазы]\n${userText}`
      : stateCard
    kept.push({ role: 'user', content: merged, economyManual: true, ...(lastUser.images?.length ? { images: lastUser.images } : {}) })
  } else {
    kept.push({ role: 'user', content: stateCard, economyManual: true })
  }
  const keptIds = new Set(kept.map(sourceId))
  const evicted = messages.filter(message => !keptIds.has(sourceId(message)))
  return { messages: kept, evicted }
}

/* ------------------------------------------------------------------------- *
 * ТЗ-АРХ-2 (§3.4): применение Phase Checkpoint на границе нового хода
 * пользователя (перенесено из пролога цикла session.ts — домен пересборки
 * фазы). Гейты: фаза завершена (маркер или закрытый трекер) + новое
 * сообщение + контекст ≥ 25k + сжатие ≥ 2.5×. Вытесненное — в архив
 * (recall), вид сохраняется.
 * ------------------------------------------------------------------------- */

export interface TurnPhaseCheckpointParams {
  chat: AgentChat
  run: { chatId: string }
  project: { dir: string }
  poolRole: "worker" | "router"
  messages: ChatMessage[]
  windowTokens: number
  /** ТЗ-АРХ-4-АУДИТ (P1-07): РЕАЛЬНО ли ход начат новым сообщением
   * пользователя (а не авто-пинком/ретраем). Раньше сюда передавалась
   * константа true — пересборка срабатывала и на пинке. */
  newUserMessage: boolean
  codeIndexFor: (dir: string) => { symbolsSnapshotSync: (absPath: string) => ReadonlyArray<{ qualifiedName: string; startLine: number; endLine: number }> | null | undefined }
  archive: (message: ChatMessage) => Promise<void>
  saveView: (view: ChatMessage[]) => Promise<void>
  commit: () => void
  observe: (counter: "phaseCheckpointsTriggered" | "phaseCheckpointTokensReclaimed", value?: number) => void
  emit: (text: string) => void
}

export async function applyTurnPhaseCheckpoint(params: TurnPhaseCheckpointParams): Promise<ChatMessage[] | undefined> {
  const { chat, project } = params
  const marker = chat.phaseCheckpoint
  const chatTasksNow = chat.tasks ?? []
  const openTasksNow = chatTasksNow.filter(task => task.status !== "done").length
  const contextTokens = params.messages.reduce((sum, message) => sum + estimateTextTokens(typeof message.content === "string" ? message.content : ""), 0)
  // Аудит c22 (P0-2): передаётся РЕАЛЬНОЕ окно модели хода — доля окна
  // работает, а не жёсткий 0 (пересборка срабатывала уже на 7 501 токене).
  const windowTokens = params.windowTokens
  // ТЗ-c22 (E-04b, регрессия приёмки): «закрытый трекер задач» = трекер
  // СУЩЕСТВУЕТ и все его задачи закрыты; пустой трекер границей фазы НЕ является.
  const phaseComplete = marker !== undefined || (chatTasksNow.length > 0 && openTasksNow === 0)
  const decision = shouldPhaseCheckpoint({ contextTokens, windowTokens, openTasks: openTasksNow, phaseComplete, newUserMessage: params.newUserMessage })
  if (!decision.apply) return undefined
  // Аудит c22 (P0-2): цель фазы в State Card — ИСХОДНАЯ задача чата (первое
  // живое user-сообщение); новая подзадача сохраняется дословно в объединённом
  // сообщении (applyPhaseCheckpoint).
  const userTurns = chat.messages.filter((message): message is Extract<typeof message, { role: "user" }> => message.role === "user")
  const firstUserText = userTurns.find(message => !message.autoKick)?.text ?? ""
  const lastUserText = [...userTurns].reverse().find(message => !message.autoKick)?.text ?? firstUserText
  // Edit Ledger: реальные правки фазы из истории чата (не со слов модели);
  // проваленные вызовы (isError) правками НЕ считаются.
  const editPaths = [...new Set(chat.messages.flatMap(message => message.role === "assistant" ? (message.toolCalls ?? []) : []).flatMap(record => {
    if (record.isError) return []
    let parsed: Record<string, unknown> = {}
    try { parsed = JSON.parse(record.args || "{}") } catch { /* битые аргументы — не правка */ }
    return classifyWriteCall(record.name, parsed)?.paths ?? []
  }))].slice(0, 12)
  const edits = editPaths.map(editPath => {
    const absPath = path.resolve(project.dir, editPath)
    let symbols: Array<{ qualifiedName: string; startLine: number; endLine: number }> | undefined
    try {
      const snapshot = params.codeIndexFor(project.dir).symbolsSnapshotSync(absPath) ?? undefined
      symbols = snapshot?.slice(0, 4).map(symbol => ({ qualifiedName: symbol.qualifiedName, startLine: symbol.startLine, endLine: symbol.endLine }))
    } catch { /* индекс недоступен — без символов */ }
    return { path: path.relative(project.dir, absPath).split(path.sep).join("/"), symbols }
  })
  const stateCard = buildStateCard({
    userGoal: firstUserText || lastUserText,
    constraints: [],
    edits,
    verified: chatTasksNow.filter(task => task.status === "done").slice(0, 8).map(task => task.text),
    discarded: [],
    openTasks: chatTasksNow.filter(task => task.status !== "done").slice(0, 6).map(task => task.text),
    summary: marker?.summary,
    nextPhaseGoal: marker?.nextPhaseGoal,
  })
  const { messages: kept, evicted } = applyPhaseCheckpoint(params.messages, stateCard)
  if (!evicted.length) return undefined
  // ТЗ-АРХ-4-АУДИТ (P1-07): провал архивации вытесненного — НЕ «продолжаем
  // как ни в чём не бывале» с обещанием recall на недоступные
  // сообщения: пересборка отменяется, история остаётся прежней (старый вид).
  let archiveFailed = false
  await Promise.all(evicted.map(async message => {
    try { await params.archive(message) } catch { archiveFailed = true }
  }))
  if (archiveFailed) {
    params.emit("Phase Checkpoint отменён: не удалось заархивировать вытесняемые сообщения (архив недоступен). История сохранена полностью.")
    return undefined
  }
  await params.saveView(kept).catch(() => { /* вид не критичен: recall ведёт архив, а не вид */ })
  chat.phaseCheckpoint = undefined
  params.commit()
  // ТЗ-c22 (E-07): телеметрия Phase Checkpoint для A/B-бенчмарка.
  params.observe("phaseCheckpointsTriggered")
  params.observe("phaseCheckpointTokensReclaimed", Math.max(0, contextTokens - estimateTextTokens(stateCard)))
  params.emit(`Phase Checkpoint: история завершённой фазы сжата в State Card (~${estimateTextTokens(stateCard)} токенов из ${contextTokens}); полный текст — в архиве (recall)`)
  return kept
}
