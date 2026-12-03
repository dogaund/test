/**
 * ARCH7 §5.4–5.5 (этап 7.2): телеметрия конвейера вызова инструмента —
 * срабатывания `normalize-args`, алиасов, правил доступа и мягкие отказы
 * необязательных стадий (`stage_failed`). Счётчики процесса; по ним ищутся
 * инструменты с плохими описаниями и падающие стадии.
 */

export interface PipelineTelemetry {
  stageFailed: Record<string, number>
  normalized: Record<string, number>
  aliases: Record<string, number>
  permissions: Record<string, number>
  lastStageError?: { stage: string; message: string; at: number }
}

const state: PipelineTelemetry = { stageFailed: {}, normalized: {}, aliases: {}, permissions: {} }

const bump = (bucket: Record<string, number>, key: string) => { bucket[key] = (bucket[key] ?? 0) + 1 }

export function recordStageFailed(stage: string, error: unknown): void {
  bump(state.stageFailed, stage)
  state.lastStageError = { stage, message: error instanceof Error ? error.message : String(error), at: Date.now() }
}

export function recordNormalization(tool: string, rule: string): void { bump(state.normalized, `${tool}:${rule}`) }
export function recordAlias(from: string, to: string): void { bump(state.aliases, `${from}→${to}`) }
export function recordPermission(kind: string, rule: string): void { bump(state.permissions, `${kind}:${rule}`) }

export function pipelineTelemetry(): PipelineTelemetry {
  return structuredClone(state)
}

export function resetPipelineTelemetry(): void {
  state.stageFailed = {}
  state.normalized = {}
  state.aliases = {}
  state.permissions = {}
  delete state.lastStageError
}

/**
 * Мягкий отказ необязательной стадии (ARCH7 §5.5): исключение не роняет вызов —
 * результат проходит без изменений, в телеметрию пишется `stage_failed`.
 * Обязательные стадии (access, guards, confirm, journal) так НЕ оборачиваются.
 */
export function softStage<T>(stage: string, input: T, run: () => T): T {
  try {
    return run()
  } catch (error) {
    recordStageFailed(stage, error)
    return input
  }
}
