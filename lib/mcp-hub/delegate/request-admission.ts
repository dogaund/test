/**
 * ТЗ V39-09: допуск КАЖДОЙ фактической сетевой попытки к провайдеру.
 *
 * Адаптер (compatibleFetch) сериализует тело и может менять его для
 * внутреннего повтора совместимости (снятие поля, восстановление reasoning,
 * перестановка compaction-блоков). Раньше валидатор протокола перед отправкой
 * только логировал, а повтор адаптера не проходил никакого допуска. Теперь
 * перед каждой попыткой вызывается `CompleteOptions.admitAttempt(body, info)`;
 * исключение `RequestAdmissionError` означает «тело НЕ отправлено» — адаптер
 * его не оборачивает в сетевую ошибку, и восстановление хода не принимает его
 * за 429/сеть (ротация модели бессмысленна: тело то же).
 *
 * Модуль без зависимостей: импортируется и адаптерами, и сессией.
 */

export type AdmissionRejectCode =
  | "body-bytes" // сериализованное тело больше допустимого размера
  | "window" // оценка входа не помещается в окно модели
  | "budget" // резерв попытки выходит за жёсткий бюджет хода
  | "protocol" // пары tool-call/result нарушены в сериализованном теле
  | "changed-after-review" // состав (схемы/изображения/модель/лимит/сообщения) изменён после review

export interface AttemptInfo {
  /** 0 — первая попытка; ≥1 — внутренний повтор адаптера. */
  index: number
  /** Сколько попыток этого complete() уже ушло в сеть. */
  sentAttempts: number
}

export class RequestAdmissionError extends Error {
  readonly code: AdmissionRejectCode
  readonly attemptIndex: number
  /** Попыток, реально отправленных ДО отказа (0 — ничего не ушло в сеть). */
  sentAttempts: number
  constructor(code: AdmissionRejectCode, message: string, attemptIndex: number, sentAttempts = 0) {
    super(message)
    Object.defineProperty(this, "name", { value: "RequestAdmissionError", configurable: true, writable: true })
    this.code = code
    this.attemptIndex = attemptIndex
    this.sentAttempts = sentAttempts
  }
}

export function isRequestAdmissionError(error: unknown): error is RequestAdmissionError {
  return error instanceof RequestAdmissionError || (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "RequestAdmissionError" && typeof (error as { code?: unknown }).code === "string")
}
