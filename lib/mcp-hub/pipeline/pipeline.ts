/**
 * ARCH7 §2.2 (этап 7.2): `ToolCallPipeline` — ОДНА реализация вызова
 * инструмента для трёх водителей (чат, воркер, внешний клиент /api/mcp).
 *
 *   1 resolve → 2 normalize-args → [хук PreToolUse] → 3 access → 4 guards →
 *   5 confirm → 6 journal → 7 execute → 8 post → [хук PostToolUse] → 9 ingest →
 *   10 record
 *
 * Хуки проекта (ARCH7 §2.6, этап 7.6) — мягкие стадии: PreToolUse стоит ДО
 * access, поэтому изменённые хуком аргументы проходят deny/ask/allow заново, а
 * «разрешить» из хука запрет не снимает; PostToolUse идёт и после встроенных
 * исполнителей стадии execute (apply_patch, run_command, batch_call).
 *
 * Стадии выполняются строго по порядку. Стадия возвращает «дальше» или
 * готовый результат (отказ с текстом, ответ из кэша, ответ встроенного
 * инструмента) — тогда оставшиеся стадии до record пропускаются, а record
 * закрывает журнал. Отказ ДО исполнения бросается PreExecutionError.
 * Мягкие стадии (§5.5) при исключении оставляют состояние как было и пишут
 * stage_failed; прочие падают громко.
 */
import { PreExecutionError } from "../pre-execution-error"
import { browserPanelContext } from "../agent/browser-panel-context"
import { consumerProfileOf, type ConsumerProfile } from "./profile"
import { recordStageFailed } from "./telemetry"
import { finishCall } from "./call-journal"
import { resolveStage } from "./stages/resolve"
import { accessStage } from "./stages/access"
import { confirmStage, guardsStage, journalStage, normalizeArgsStage } from "./stages/pre-execute"
import { executeStage } from "./stages/execute"
import { ingestStage, postStage, recordStage } from "./stages/post-execute"
import { postToolUseStage, preToolUseStage } from "./stages/hooks"
import type { HubPipelinePort, PipelineRequest, PipelineStage, PipelineState } from "./types"

/** Порядок стадий (ARCH7 §2.2). */
function pipelineStages(): readonly PipelineStage[] {
  return [resolveStage, normalizeArgsStage, preToolUseStage, accessStage, guardsStage, confirmStage, journalStage, executeStage, postStage, postToolUseStage, ingestStage, recordStage]
}

export interface PipelineRunOptions {
  /** Профиль потребителя; по умолчанию — из контекста вызова (browserPanelContext). */
  profile?: ConsumerProfile
  /** Трасса стадий для тестов и отладки. */
  onState?: (state: PipelineState) => void
}

export class ToolCallPipeline {
  constructor(private readonly port: HubPipelinePort, private readonly stages: readonly PipelineStage[] = pipelineStages()) {}

  async run(request: PipelineRequest, opts: PipelineRunOptions = {}): Promise<unknown> {
    // Д1: резервное копирование блокирует вызов ДО отправки серверу.
    if (this.port.backupBusy()) throw new PreExecutionError("Выполняется резервное копирование или восстановление состояния")
    request.signal?.throwIfAborted()
    const state: PipelineState = {
      request,
      profile: opts.profile ?? consumerProfileOf(browserPanelContext.getStore()),
      name: request.name,
      args: request.args,
      trace: [],
      normalized: [],
    }
    opts.onState?.(state)
    let finished = false
    try {
      for (const stage of this.stages) {
        if (finished && stage.id !== "record" && !(stage.afterExecuteResult && state.earlyFrom === "execute")) continue
        state.trace.push(stage.id)
        const outcome = await this.runStage(stage, state)
        if (!finished && "result" in outcome) {
          state.result = outcome.result
          state.earlyResult = true
          state.earlyFrom = stage.id
          finished = true
        }
      }
      return state.result
    } catch (error) {
      // ARCH7 §7.1 (этап 7.4): отмена (notifications/cancelled, остановка сессии) — «отменено», не «неизвестно».
      finishCall(state.journalId, request.signal?.aborted ? "cancelled" : error instanceof PreExecutionError ? "denied" : "thrown")
      // Сбой после начала вызова сервера — в журнал хаба (как раньше в callTool).
      if (state.callStartedAt !== undefined && state.target?.kind === "server") {
        const message = error instanceof Error ? error.message : String(error)
        this.port.logger.error(state.target.server, `Ошибка вызова ${state.target.tool}: ${message}`)
      }
      throw error
    }
  }

  private async runStage(stage: PipelineStage, state: PipelineState) {
    if (!stage.soft) return stage.run(state, this.port)
    const before = { name: state.name, args: state.args, normalized: [...state.normalized] }
    try {
      return await stage.run(state, this.port)
    } catch (error) {
      if (error instanceof PreExecutionError) throw error
      recordStageFailed(stage.id, error)
      state.name = before.name
      state.args = before.args
      state.normalized = before.normalized
      return { next: true as const }
    }
  }
}
