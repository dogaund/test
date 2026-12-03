
import type { ToolCallRecord, AgentTask } from "../types"

/**
 * ТЗ-АРХ-1, Столп 4 (§3.12): SupervisorController — контрольные точки
 * и перехват.
 *
 * ТЗ-АРХ-2 (§3.4.2, упрощение): РЕАЛЬНЫЙ контроллер — из session.ts перенесены
 * счётчики вето (supConsecVetoes / supCheckpointIdx / supervisorTakenOver),
 * применение вето (emit + перехват пула ROUTER) и решение о контрольной точке.
 * session.ts остаётся только создание контроллера и 2 вызова
 * (onTaskAdvance / onFinalReply) — как требует карта §4.2 DAG.
 */

export const SUPERVISOR_TAKEOVER_VETOES = 2

/** Откат статуса задачи, отклонённой вето надзирателя (§3.12). Возвращает
 *  обновлённый список задач (или исходный, если задача не найдена). */
export function rollbackVetoedTask(tasks: readonly AgentTask[], closedText: string): { tasks: AgentTask[]; rolled: boolean } {
  const next = [...tasks]
  for (let i = next.length - 1; i >= 0; i--) {
    const task = next[i]
    if (task.status === "done" && (task as { text?: string }).text === closedText) {
      next[i] = { ...task, status: "in-progress" }
      return { tasks: next, rolled: true }
    }
  }
  return { tasks: next, rolled: false }
}

/** Пометка takeover для эфемерного <state> (кэш префикса не трогается). */
export function takeoverStateNote(): string {
  return "[Режим: перехват Надзирателем (ROUTER) — доделай задачу напрямую]"
}

export interface SupervisorReview {
  verdict: "veto" | "accept" | "unavailable"
  claim?: string
  model?: string
}

export interface SupervisorHooks {
  /** Диагностическое замечание в ленту хода. */
  note: (text: string) => void
  endpoint: (providerId: string, model: string) => void
  /** Разрешён ли перехват (ход уже на пуле ROUTER — перехватывать незачем). */
  canTakeOver?: () => boolean
  /** Аренда эндпоинта из пула ROUTER для перехвата (null — пул недоступен). */
  acquireRouter: () => { providerId: string; model: string } | null
  /** Контрольная точка: суд над артефактами с прошлой точки. */
  review: (subject: string, since: ToolCallRecord[], finalText: string) => Promise<SupervisorReview>;
  /** Откат отклонённой задачи в трекере (atomарно, §3.12). */
  rollbackTask: (closedText: string) => void
  /** Правка уже закоммиченного tool-результата tasks__advance (c14, дефект 4). */
  amendVetoedToolResult: (callId: string, closedText: string, claim: string) => void
  /** Достаточно ли записей для контрольной точки финала. */
  finalReviewEligible: (records: readonly ToolCallRecord[]) => boolean
}

/** Контроллер Надзирателя: единый исполнитель веток режима supervisor. */
export class SupervisorController {
  /** Индекс в записях хода, до которого работа уже проверена. */
  private checkpointIdx = 0
  /** Вето подряд: сбрасывается принятой точкой, на пороге — перехват. */
  private consecVetoes = 0
  /** Перехват состоялся: до конца хода работаем пулом ROUTER. */
  takenOver = false
  /** Претензия последнего вето (для директивы продолжения). */
  lastClaim?: string

  constructor(private readonly hooks: SupervisorHooks) {}

  /** Применение вето: заметка, серия, перехват на пороге (§3.12). */
  applyVeto(subject: string, claim: string, model?: string): void {
    this.consecVetoes++
    this.hooks.note(`надзиратель${model ? ` ${model}` : ""}: ${subject} — отклонено (вето ${this.consecVetoes}): ${claim}`)
    this.lastClaim = claim
    if (this.consecVetoes >= SUPERVISOR_TAKEOVER_VETOES && !this.takenOver && (this.hooks.canTakeOver?.() ?? true)) {
      const taken = this.hooks.acquireRouter()
      if (taken) {
        this.takenOver = true
        this.hooks.endpoint(taken.providerId, taken.model)
        this.hooks.note(`надзиратель перехватил ход: ${SUPERVISOR_TAKEOVER_VETOES} вето подряд — доделывает пул ROUTER (${taken.providerId}/${taken.model})`)
      } else {
        this.hooks.note("надзиратель хотел перехватить ход, но пул ROUTER недоступен — воркер продолжает")
      }
    }
  }

  /** Контрольная точка «закрыта задача» (после коммита tasks__advance).
   * Возвращает true, если наложено вето (остаток пачки не исполняется). */
  async onTaskAdvance(callId: string, closedText: string, records: readonly ToolCallRecord[], finalText: string): Promise<boolean> {
    const since = records.slice(this.checkpointIdx)
    this.checkpointIdx = records.length
    const review = await this.hooks.review(`закрыта задача «${closedText}»`, since, finalText)
    if (review.verdict === "veto") {
      this.applyVeto(`задача «${closedText}»`, review.claim ?? "работа не принята", review.model)
      this.hooks.rollbackTask(closedText)
      this.hooks.amendVetoedToolResult(callId, closedText, review.claim ?? "работа не принята")
      return true
    }
    if (review.verdict === "accept") {
      this.consecVetoes = 0
      this.hooks.note(`надзиратель${review.model ? ` ${review.model}` : ""}: задача «${closedText}» принята`)
    } else {
      this.hooks.note("надзиратель недоступен — контрольная точка пропущена")
    }
    return false
  }

  /** Контрольная точка финального ответа/подтверждения хода.
   * Возвращает true при вето (вызывающий код продолжает работу). */
  async onFinalReply(subject: string, records: readonly ToolCallRecord[], finalText: string, requireRecords = true, acceptNote = "работа принята"): Promise<boolean> {
    if (requireRecords && !this.hooks.finalReviewEligible(records)) return false
    const since = records.slice(this.checkpointIdx)
    this.checkpointIdx = records.length
    const review = await this.hooks.review(subject, since, finalText)
    if (review.verdict === "veto") {
      this.applyVeto(subject, review.claim ?? "работа не принята", review.model)
      return true
    }
    if (review.verdict === "accept") {
      this.consecVetoes = 0
      this.hooks.note(`надзиратель${review.model ? ` ${review.model}` : ""}: ${acceptNote}`)
    } else {
      this.hooks.note("надзиратель недоступен — финальная точка пропущена")
    }
    return false
  }

  /** Сброс серии вето (принятая точка вне контроллера). */
  reset(): void {
    this.consecVetoes = 0
  }
}
