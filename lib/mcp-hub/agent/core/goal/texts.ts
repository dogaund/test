import type { CriterionStatus, GoalDecision, GoalStatus } from "../goal-decision"
import type { TurnEndReason } from "../../turn-budget"
import {
  PERSIST_BROWSER_REBUKE,
  PERSIST_BROWSER_UNAVAILABLE_REBUKE,
  PERSIST_CONSOLE_ERRORS_REBUKE,
  PERSIST_CONSOLE_REBUKE,
  PERSIST_PROBE_BROWSER_UNAVAILABLE_SUFFIX,
  PERSIST_UNAPPLIED_CODE_REBUKE,
} from "../web-gates"

/**
 * ARCH6 §3.3: ЕДИНСТВЕННЫЙ источник текстов машины цели — пробы, пинки,
 * отповеди, заметки, отчёт приёмки и причины блокировки автопродолжения
 * (прежде: completion-policy.ts, persist-fsm.ts, goal-lifecycle-fsm.ts).
 * Развилки отповедей строятся ТОЛЬКО по полям GoalDecision.
 */

const PERSIST_PROBE =
  "Ты всё сделал? Ровно два допустимых ответа. Если работа ПОЛНОСТЬЮ завершена и больше нечего делать — " +
  "ответь ровно одним словом: yes. Если НЕ всё готово — НЕ отвечай «нет»/no и не описывай оставшееся: " +
  "вместо ответа сразу продолжай работу в этом же ходе (вызывай инструменты), пока не доделаешь. " +
  "Если ты перечислил «как продолжить», «следующие шаги», варианты или предложил что-то реализовать по запросу — " +
  "это НЕ конец: сам реши, как лучше, и молча реализуй всё перечисленное наилучшим образом. " +
  "Код в тексте ответа не считается сделанной работой — сам запиши его в файлы инструментами. " +
  "Пользователь не выполняет инструменты и ничего не запускает — никогда не перекладывай действия на него. " +
  "Не спрашивай, не предлагай, не жди подтверждения — просто доделай до конца."

/** Дополнение к PERSIST_PROBE для веб-проектов с доступными браузерными MCP:
 *  модель узнаёт о требовании браузерной проверки ДО первого «yes»,
 *  а не из отповеди. */
const PERSIST_PROBE_BROWSER_SUFFIX =
  " Это веб-проект: перед yes ОБЯЗАТЕЛЬНО проверь результат в браузере (инструменты pw__* / cdt__*) — " +
  "для статического HTML передай в navigate абсолютный путь к файлу (например /vercel/share/v0-project/index.html) — " +
  "хаб сам превратит его в рабочий URL; проверь консоль на ошибки и убедись, что интерфейс реально работает."

export const PERSIST_NOT_DONE_DIRECTIVE =
  "Ты сам подтвердил, что работа не завершена. Не отвечай «нет» и не жди новых вопросов — " +
  "прямо сейчас продолжай работу: сам реши, что осталось, и доделай всё наилучшим образом " +
  "(вызывай инструменты). Код в тексте ответа работой не считается — записывай его в файлы сам. " +
  "Когда ВСЁ будет полностью готово — ответь ровно одним словом: yes."

/** Пинок простаивающего чата в режиме «Добиваться окончания». */
export const PERSIST_KICK =
  "Работа ещё не подтверждена как завершённая. Сам реши, что осталось сделать, и доделай всё " +
  "наилучшим образом (вызывай инструменты) — не спрашивай и не жди подтверждения. " +
  "Код в тексте ответа не считается работой: сам запиши его в файлы инструментами. " +
  "Пользователь не выполняет инструменты — никогда не проси его что-то запустить или обновить. " +
  "Если ВСЁ полностью готово и делать больше нечего — ответь ровно одним словом: yes."

/** Отповедь на «yes» без единого реального действия. */
export const PERSIST_LAZY_YES_REBUKE =
  "Ты ответил yes, но не выполнил НИ ОДНОГО реального действия. Ведение списка задач " +
  "(tasks__set/tasks__advance) — не работа: закрытый трекер без вызовов рабочих инструментов " +
  "ничего не доказывает. Код в тексте ответа работой тоже не считается — запиши его в файлы сам " +
  "(fs__write_file и другие инструменты), пользователя ни о чём не проси. Молча реализуй " +
  "оставшиеся шаги наилучшим образом. Если ты уверен, что всё действительно готово и работа " +
  "была реализована ранее, — повтори ровно одно слово: yes."

/** Отповедь на «yes» без сделанного и распознанного скриншота. */
export const PERSIST_SCREENSHOT_REBUKE =
  "Ты ответил yes, но скриншот страницы не сделан или не распознан. " +
  "Консоль без ошибок не гарантирует правильный ВИД страницы (пустой экран, съехавшая вёрстка). " +
  "Сделай скриншот инструментом (take_screenshot / browser_take_screenshot), дождись его распознавания " +
  "(описание появится в результате), исправь найденные визуальные проблемы и отвечай yes только после этого."

/** Автоответ на ask_user в режиме «Добиваться окончания». */
export const PERSIST_AUTO_ANSWER =
  "Реши сама, как лучше, и сделай наилучшим образом. Продолжай работу до полного завершения, больше вопросов не задавай."

const ACTIONS_REBUKE = "Сначала проверь результат прерванных действий чтением и recovery__resolve. yes не подтверждает их выполнение."

/**
 * c17 (аудит c16, D-04): маркеры незавершённости в финальном тексте хода —
 * основания НЕ применять Zero-Probe Fast Path (проба остаётся).
 */
export const PERSIST_INCOMPLETE_MARKERS: RegExp[] = [
  /(^|\n)\s*(?:[-*•]|\d+[.)])\s*(?:следующ(?:ие|им)\s+шаг(?:и|ом|ах)?|дальнейшие\s+шаги|next\s+steps?|план\s+дальнейших\s+действий)/i,
  /если\s+(?:за)?хотите|при\s+желании|если\s+(?:потребуется|нужно|понадобится)|хотите,\s+(?:я\s+)?|могу\s+(?:также|дополнительно|ещё)/i,
  /if\s+you\s+(?:want|'d\s+like|would\s+like)|want\s+me\s+to|shall\s+i\s|should\s+i\s+(?:continue|proceed|also)/i,
]
export function looksIncompletePersistReply(text: string): boolean {
  const t = text.trim()
  if (!t) return true
  // Вопрос в конце — модель ждёт решения пользователя, работа не завершена.
  if (/[?]\s*["»'\]]*\s*$/.test(t)) return true
  return PERSIST_INCOMPLETE_MARKERS.some(re => re.test(t))
}

/** ТЗ-c22 (B-10): прямые призывы внести правку вручную (RU/EN). */
export const UNAPPLIED_EDIT_INSTRUCTION_RE: RegExp[] = [
  /(?:замени(?:те)?|обнови(?:те)?|добавь(?:те)?|вставь(?:те)?|измени(?:те)?|поправь(?:те)?|исправь(?:те)?|удали(?:те)?)\s+(?:в\s+файле|строк[уи]|код|следующ|этот\s+фрагмент|на\s+следующ)/i,
  /(?:открой(?:те)?\s+файл|примени(?:те)?\s+(?:этот\s+)?патч|внеси(?:те)?\s+(?:эти\s+)?(?:правки|изменения))/i,
  /(?:replace|update|add|insert|change|modify|apply)\s+(?:in\s+the\s+file|this\s+(?:patch|code|snippet)|the\s+following\s+(?:code|lines)|your\s+file)/i,
  /(?:you\s+(?:can|should|need\s+to)\s+(?:replace|update|edit|modify|apply|run)|paste\s+this\s+into)/i,
]

/** Есть ли в ответе неприменённая правка: дифф-блок или призыв «замени сам». */
export function hasUnappliedEditInReply(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  // a) Явный патч текстом вместо apply_patch.
  if (/```diff\b|^\*\*\*\s*Begin Patch\b|@@\s*-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@/m.test(t)) return true
  // b) Прямые призывы внести правку вручную (RU/EN).
  if (UNAPPLIED_EDIT_INSTRUCTION_RE.some(re => re.test(t))) return true
  // Аудит c22 (P2-5): «замени <что-либо> на следующий/такой».
  if (/(?:замени|заменить|обнови|обновить|измени|изменить|поправь|исправь|удали|вставь|добавь)[а-яё]*\s+[^.\n]{1,60}?\s+на\s+(?:такой|следующий|этот|так)/i.test(t)) return true
  if (/replace\s+[^.\n]{1,60}?\s+with\s+(?:this|the\s+following)/i.test(t)) return true
  // c) Крупный код-блок БЕЗ императива — не триггер (аудит c22, P2-5).
  return false
}

/* ------------------------------------------------------------------------- *
 * Чтение решения: какие доказательства недостают (только поля GoalDecision).
 * ------------------------------------------------------------------------- */

type WebGap = "navigate" | "console-errors" | "console" | "screenshot" | "static" | null

/** Чего не хватает браузерной проверке по фактам решения. */
function webGap(d: GoalDecision): WebGap {
  const web = d.web
  if (!web) return null
  if (!web.browserAvailable) {
    // Браузер недоступен: пробел модели — только невыполненная статическая
    // самопроверка; обязательный браузер (blocked) и «только статика» (partial) — нет.
    return d.criteria.some(c => c.code === "web-static-missing") ? "static" : null
  }
  if (!web.inProject) return "navigate"
  if (web.consoleAvailable && web.console === "errors") return "console-errors"
  if (web.consoleAvailable && web.console !== "clean") return "console"
  if (web.screenshotAvailable && !web.screenshot) return "screenshot"
  return null
}

const hasUnresolvedActions = (d: GoalDecision) => d.criteria.some(c => c.kind === "actions" && c.status !== "passed")
const hasOpenTasks = (d: GoalDecision) => d.criteria.some(c => c.kind === "tasks" && c.status === "failed")
const hasUnappliedEdit = (d: GoalDecision) => d.criteria.some(c => c.code === "unapplied-edit")

/** Отповедь на непринятое «yes» — строго по решению. Порядок: прерванные
 * действия → задачи → браузер → консоль (ошибки/не прочитана) → скриншот →
 * неприменённая правка → «yes» без работы (решение verified) → браузер
 * недоступен (статическая самопроверка) → общий отчёт решения. */
export function persistRebukeText(d: GoalDecision, ctx: { openTasks: ReadonlyArray<{ text: string }> }): string {
  if (hasUnresolvedActions(d)) return ACTIONS_REBUKE
  if (hasOpenTasks(d)) {
    const list = ctx.openTasks.length ? ctx.openTasks.map(t => `- ${t.text}`).join("\n") : "- (см. панель задач)"
    return `Ты ответил yes, но список задач не закрыт — остались невыполненные шаги:\n${list}\n` +
      "Выполни их по-настоящему (вызывай инструменты) и закрывай каждый через tasks__advance. " +
      "Если какой-то шаг уже сделан ранее — просто закрой его через tasks__advance. Отвечай yes только когда список полностью закрыт."
  }
  const gap = webGap(d)
  if (gap === "navigate") return PERSIST_BROWSER_REBUKE
  if (gap === "console-errors") return PERSIST_CONSOLE_ERRORS_REBUKE
  if (gap === "console") return PERSIST_CONSOLE_REBUKE
  if (gap === "screenshot") return PERSIST_SCREENSHOT_REBUKE
  if (hasUnappliedEdit(d)) return PERSIST_UNAPPLIED_CODE_REBUKE
  if (d.status === "verified") return PERSIST_LAZY_YES_REBUKE
  if (gap === "static") return PERSIST_BROWSER_UNAVAILABLE_REBUKE
  return goalRebukeText(d)
}

/** Текст пробы «всё ли сделано?»: требование проверки озвучивается ДО «yes». */
export function persistProbeText(d: GoalDecision): string {
  const web = d.web
  if (!web) return PERSIST_PROBE
  if (!web.browserAvailable) return PERSIST_PROBE + PERSIST_PROBE_BROWSER_UNAVAILABLE_SUFFIX
  return webGap(d) ? PERSIST_PROBE + PERSIST_PROBE_BROWSER_SUFFIX : PERSIST_PROBE
}

/** Заметка ленты о непринятом «yes» (тот же источник, что и отповедь). */
export function persistRejectNote(d: GoalDecision, probe: number, openTasks: number): string {
  const head = "режим «Добиваться окончания»: «yes» не принят —"
  if (hasOpenTasks(d)) return `${head} в списке задач ${openTasks} незакрытых (проверка ${probe})`
  const gap = webGap(d)
  if (gap === "console-errors") return `${head} в консоли браузера есть ошибки (проверка ${probe})`
  if (gap === "navigate") return `${head} браузерная проверка веб-проекта не проводилась (проверка ${probe})`
  if (gap === "static") return `${head} браузерные инструменты не подключены, нужна статическая проверка (проверка ${probe})`
  if (d.status !== "verified") return `${head} ${goalStatusLabel(d.status)}: ${d.reasons.slice(0, 3).join("; ")} (проверка ${probe})`
  return `режим «Добиваться окончания»: «yes» без работы не принят — проверка ${probe}`
}

/* ------------------------------------------------------------------------- *
 * Видимый отчёт и общая отповедь по решению (перенесено из goal-decision.ts).
 * ------------------------------------------------------------------------- */

export function goalStatusLabel(status: GoalStatus | "legacy_unverified"): string {
  switch (status) {
    case "verified": return "выполнено и проверено"
    case "partial": return "частично / не проверено"
    case "needs_work": return "не завершено"
    case "blocked": return "заблокировано"
    case "needs_approval": return "нужно решение пользователя"
    default: return "завершено ранее (без доказательств)"
  }
}

/** Видимый отчёт для UI/журнала. */
export function formatGoalReport(d: GoalDecision): string {
  const mark = (s: CriterionStatus) => (s === "passed" ? "+" : s === "unavailable" || s === "unknown" ? "?" : s === "not_required" ? "·" : "!")
  const lines = d.criteria.map(c => `${mark(c.status)} ${c.criterionId}: ${c.report}`)
  return `приёмка цели [${goalStatusLabel(d.status)}]: ${lines.join("; ")}${d.reasons.length ? ` — причины: ${d.reasons.join("; ")}` : ""}`
}

/** Отповедь модели на «yes» по причинам решения (без новых платных вопросов). */
export function goalRebukeText(d: GoalDecision): string {
  const failed = d.criteria.filter(c => c.status === "failed" || c.status === "unknown").map(c => `- ${c.report}`)
  return `Ты ответил yes, но завершение не подтверждено фактами (${goalStatusLabel(d.status)}):\n${failed.join("\n") || d.reasons.map(r => `- ${r}`).join("\n")}\n` +
    "Слова и успешные вызовы не доказывают результат: примени правки инструментами, перезапусти упавшие/устаревшие проверки на текущем состоянии и проверь нужную страницу. Отвечай yes только после этого."
}

/* ------------------------------------------------------------------------- *
 * Причины блокировки автопродолжения (терминальные исходы хода).
 * ------------------------------------------------------------------------- */

const TERMINAL_TEXT: Partial<Record<TurnEndReason, string>> = {
  "recovery-stuck": "Ход остановлен recovery-stuck: есть неподтверждённое прерванное действие, а модель не вызвала recovery__resolve. Проверьте состояние файлов и разрешите продолжение вручную.",
  "loop-guard": "Ход остановлен защитой от зацикливания (loop-guard): те же вызовы повторяются без продвижения. Смените подход или разрешите продолжение вручную.",
  "tool-fail-cap": "Ход остановлен: серия проваленных вызовов инструментов без замены в пуле. Смените модель или расширьте пул, затем разрешите продолжение вручную.",
  "fatal-error": "Ход остановлен неисправимой ошибкой (конфигурация/провайдер). Автопродолжение остановлено — проверьте пулы и ключи, затем разрешите продолжение вручную.",
  "persist-cap": "Ход остановлен: исчерпан бюджет проверок окончания за ход (8). Автопродолжение остановлено — проверьте результат и при необходимости разрешите продолжение вручную.",
  "persist-stuck": "Ход остановлен: модель зациклилась на проверках окончания, а замены в пуле нет. Автопродолжение остановлено — смените модель/пул или разрешите продолжение вручную.",
  "goal-blocked": "Ход остановлен: цель не может быть подтверждена без участия пользователя (обязательная проверка недоступна или нужна санкция на изменения). Повтор той же попытки не поможет — устраните причину, указанную в отчёте приёмки, затем разрешите продолжение.",
  "budget": "Ход остановлен бюджетом входных токенов (turnInputBudget). Автопродолжение остановлено: поднимите бюджет хода в настройках проекта, включите режим экономии токенов или разрешите продолжение вручную.",
}

/** Текст терминальной причины для фазы blocked (undefined — исход не терминален). */
export function terminalPersistReason(outcome: { endReason?: TurnEndReason }): string | undefined {
  return outcome.endReason ? TERMINAL_TEXT[outcome.endReason] : undefined
}

export const PLAN_BLOCK_REASON = "Ход в режиме плана завершён, а автопродолжение в режиме плана отключено (план не записывает файлы). Запустите план кнопкой «Выполнить», выключите режим плана или разрешите продолжение вручную."
export const kickCapReason = (maxKicks: number, tail = "проверьте чат, при необходимости уточните задачу и разрешите продолжение.") => `Достигнут предел авто-пинков (${maxKicks}) с последнего сообщения пользователя без подтверждённого завершения. Автопродолжение остановлено: ${tail}`
export const failuresBlockReason = (failures: number) => `${failures} ходов подряд завершались сбоем (лимиты/сеть провайдера) без единого успешного. Автопродолжение остановлено: проверьте доступность пулов и ключей, затем разрешите продолжение.`
export const stagnantBlockReason = (stagnant: number) => `Серия из ${stagnant} ходов без реального продвижения (не закрыт ни один шаг задач, файлы не менялись). Автопродолжение остановлено. Проверьте чат: уточните задачу, смените подход или модель, затем разрешите продолжение.`
export const STAGNANT_REASON = "Несколько ходов без прогресса. Следующая попытка должна использовать другой подход."
export const ACTIONS_UNRESOLVED_REASON = "Результат действия неизвестен. Агент автоматически проверит состояние перед продолжением."
export const ACTIONS_UNAVAILABLE_REASON = "Ожидание доступности журнала действий; повторные изменения запрещены."
export const USER_STOP_REASON = "Остановлено пользователем"
export const USER_CONTINUE_REASON = "Пользователь разрешил продолжение после остановки автопродолжения."
export const HISTORY_EDITED_REASON = "История изменена пользователем"
export const CRASH_RESUME_REASON = "Продолжение после перезапуска"
export const CRASH_VERIFY_REASON = "Агент проверит результат прерванного действия перед продолжением"
export const STAGNANT_KICK_HINT = "\nПредыдущие подходы не дали нового результата. Изучи ошибки, выбери другой способ решения и проверь его; не повторяй одинаковые вызовы."
