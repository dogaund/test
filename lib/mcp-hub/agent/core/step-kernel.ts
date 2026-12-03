import type { ToolCall } from "../../protocol"

/**
 * ARCH5 §3.3.2: ЕДИНЫЙ исполняемый конвейер итерации — общий для главного
 * агента (TurnStepEngine, core/turn-engine.ts) и дочернего воркера
 * (WorkerSession, delegate/worker.ts). Ядро владеет ТОЛЬКО порядком фаз и
 * счётчиком итераций; содержимое фаз — у адаптера роли:
 *
 *   loop: BEGIN_REQUEST (граница loop-guard)
 *         → GUARD (стоп / лимиты / пре-флайт контекста)
 *         → REQUEST (PREPARE_CONTEXT → ADMIT_REQUEST → CALL_LLM [→ TURN_RECOVERY])
 *         → EVALUATE_REPLY: есть toolCalls → EXECUTE_TOOLS → INGEST_RESULTS
 *                           только текст  → CompletionPolicy роли
 *         → continue | retry (та же итерация) | done (результат роли)
 *   после цикла → EXHAUSTED (предел итераций)
 *
 * Что общее у ролей сверх порядка фаз (вызывается адаптерами):
 *  - допуск каждой сетевой попытки и журнал расходов — core/turn-transport
 *    (completeWithAdmission: PreparedRequest + admitNetworkAttempt + UsageLedger);
 *  - компакция — core/context-engine / core/context-helpers (runPhysicalStage,
 *    runProviderCompactionStage);
 *  - нормализация результата — core/tool-result-ingestor (ingestToolResult);
 *  - доступ — core/tool-catalog + core/tool-guards (toolAccessDenial,
 *    largeFileSkeletonGuard);
 *  - замороженные параметры — core/turn-config (resolveSharedRuntime).
 *
 * Чистый модуль: без диска, сети, таймеров и настроек.
 */

export type StepOutcome<R> =
  | { kind: "continue" }
  /** Повтор той же итерации (счётчик не растёт): ротация после 429 и т.п. */
  | { kind: "retry" }
  | { kind: "done"; result: R }

export interface StepReply {
  text: string
  toolCalls: ToolCall[]
}

export interface StepPhases<R, Reply extends StepReply> {
  /** Граница запроса: подсказки loop-guard прошлого запроса считаются показанными. */
  beginRequest(iter: number): void
  /** Стоп/лимиты/пре-флайт ДО запроса. null — продолжать. */
  guard(iter: number): Promise<StepOutcome<R> | null> | StepOutcome<R> | null
  /** PREPARE_CONTEXT → ADMIT_REQUEST → CALL_LLM. */
  request(iter: number): Promise<{ kind: "reply"; reply: Reply } | StepOutcome<R>>
  /** Ответ только текстом — политика завершения роли. */
  evaluateText(reply: Reply, iter: number): Promise<StepOutcome<R>>
  /** Ответ с вызовами — исполнение и ингест результатов. */
  executeTools(reply: Reply, iter: number): Promise<StepOutcome<R>>
  /** Предел итераций исчерпан. */
  exhausted(): R | Promise<R>
}

export const CONTINUE: StepOutcome<never> = { kind: "continue" }
export const RETRY: StepOutcome<never> = { kind: "retry" }
export const done = <R>(result: R): StepOutcome<R> => ({ kind: "done", result })

/** Единый цикл итераций роли (агент / воркер). */
export async function runStepLoop<R, Reply extends StepReply>(maxIterations: number, phases: StepPhases<R, Reply>): Promise<R> {
  for (let iter = 0; iter < maxIterations; iter++) {
    phases.beginRequest(iter)
    const guard = await phases.guard(iter)
    if (guard) {
      if (guard.kind === "done") return guard.result
      if (guard.kind === "retry") iter--
      continue
    }
    const requested = await phases.request(iter)
    let outcome: StepOutcome<R>
    if (requested.kind === "reply") {
      outcome = requested.reply.toolCalls.length > 0
        ? await phases.executeTools(requested.reply, iter)
        : await phases.evaluateText(requested.reply, iter)
    } else {
      outcome = requested
    }
    if (outcome.kind === "done") return outcome.result
    if (outcome.kind === "retry") iter--
  }
  return phases.exhausted()
}
