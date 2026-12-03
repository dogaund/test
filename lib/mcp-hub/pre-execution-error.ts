/**
 * Ошибка, возникшая ДО отправки вызова серверу или встроенному инструменту
 * (разбор аргументов, проверка имени). Ничего не выполнялось, поэтому журнал
 * действий не должен помечать вызов как «неопределённый» и закрывать запись.
 */
export class PreExecutionError extends Error {
  readonly preExecution = true
  constructor(message: string) {
    super(message)
    this.name = "PreExecutionError"
  }
}

export function isPreExecutionError(error: unknown): error is PreExecutionError {
  return error instanceof PreExecutionError || (typeof error === "object" && error !== null && (error as { preExecution?: unknown }).preExecution === true)
}
