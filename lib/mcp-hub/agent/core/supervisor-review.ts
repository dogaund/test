import type { CompleteOptions } from "../../delegate/llm-client"
import type { WorkerCompletion } from "../../protocol"
import { splitThinking } from "../session-utils"
import type { ActiveRun, EndpointLease, AgentEvent } from "../session-types"
import type { ToolCallRecord } from "../types"
import { estimateTextTokens } from "../token-estimate"
import { recordRequest } from "../request-journal"

/**
 * ТЗ-АРХ-3 (§3.2.2): контрольная точка Надзирателя — вынесена из session.ts
 * (бюджет строк KPI §3.0). Надзиратель судит по АРТЕФАКТАМ (вызовы
 * инструментов, диффы файлов, ошибки), а не по словам воркера — слова «работа
 * завершена» уже обманывали формальную приёмку. Сводка вместо полного
 * контекста: на порядок дешевле по токенам, а фактов для вердикта достаточно.
 *
 * Мягкая деградация: пул ROUTER пуст/исчерпан или ответ не разобран — точка
 * пропускается с вердиктом unavailable, ход НЕ блокируется.
 */
export interface SupervisorReviewDeps {
  acquire: (pool: "worker" | "router" | "vision", tokens: number, forced: string | null, opts?: { requireVision?: boolean; requireTools?: boolean; maxOutputTokens?: number }) => EndpointLease | null
  emit: (run: ActiveRun, event: AgentEvent) => void
  /** Ауксилиарный LLM-вызов с учётом ревью/метрик (reviewedAuxiliaryCompletion сессии). */
  auxiliaryCompletion: (run: ActiveRun, lease: EndpointLease, options: CompleteOptions) => Promise<WorkerCompletion>
  logger: { warn: (message: string) => void }
}

export async function runSupervisorReview(
  deps: SupervisorReviewDeps,
  run: ActiveRun,
  subject: string,
  userGoal: string,
  records: ToolCallRecord[],
  lastText: string,
): Promise<{ verdict: "accept" | "veto" | "unavailable"; claim?: string; model?: string }> {
  const recordLines = records
    .map((r) => {
      const args = r.args.length > 300 ? `${r.args.slice(0, 300)}…` : r.args
      const diff = r.fileDiff ? `\n  дифф:\n${r.fileDiff.slice(0, 1500)}` : ""
      const res = r.isError ? ` → ОШИБКА: ${r.result.slice(0, 200)}` : ""
      return `- ${r.name}(${args})${res}${diff}`
    })
    .join("\n")
    // Общий потолок сводки: гигантские диффы не должны выбивать контекст.
    .slice(0, 12_000)
  const prompt =
    `Задание пользователя: ${userGoal.slice(0, 1000)}\n\n` +
    `Контрольная точка: ${subject}\n\n` +
    `Вызовы инструментов исполнителя с прошлой точки (аргументы усечены):\n${recordLines || "(вызовов не было)"}\n\n` +
    `Последний ответ исполнителя: ${lastText.slice(0, 1500) || "(нет)"}\n\n` +
    "Ты — надзиратель за LLM-исполнителем. Суди ТОЛЬКО по вызовам и диффам выше, словам исполнителя не верь. " +
    "Если работа точки выполнена по-настоящему и без явных дефектов — ответь ровно: ПРИНЯТО. " +
    "Если нет — ответь с первой строки: ОТКЛОНЕНО: <конкретная претензия и что исправить, 1-3 предложения>."
  const sLease = deps.acquire("router", estimateTextTokens(prompt), null, {})
  if (!sLease) return { verdict: "unavailable" }
  try {
    sLease.noteStart()
    const t0 = Date.now()
    // Тот же контракт видимости, что у vision-запроса: проверка — обычный
    // LLM-вызов, UI показывает обратный отсчёт его сторожевого срока.
    deps.emit(run, {
      type: "llm-wait",
      deadlineAt: t0 + sLease.requestTimeoutMs,
      model: `${sLease.providerId}/${sLease.model} (надзор)`,
    })
    const completion = await deps.auxiliaryCompletion(run, sLease, {
      onRequestBody: body => { try { recordRequest(run.chatId, sLease.providerId, sLease.model, body, {runId:run.runId, revision:run.reviewRevision ?? run.prepared?.revision, reason:"Проверка надзирателя"}) } catch (error) { deps.logger.warn(String(error)) } },
      messages: [{ role: "user", content: prompt }],
      signal: run.abort.signal,
      maxOutputTokens: Math.min(sLease.maxOutputTokens, 1024),
    })
    deps.emit(run, { type: "llm-wait", deadlineAt: Date.now() + sLease.requestTimeoutMs, phase: "process" })
    sLease.success({
      latencyMs: Date.now() - t0,
      genMs: completion.timing.genMs,
      ttftMs: completion.timing.ttftMs,
      outputTokens: completion.usage.outputTokens,
    })
    const text = splitThinking(completion.text).text.trim()
    const model = `${sLease.providerId}/${sLease.model}`
    if (/^принято/i.test(text)) return { verdict: "accept", model }
    const m = text.match(/^отклонено[:\s]*/i)
    if (m) return { verdict: "veto", claim: text.slice(m[0].length).trim() || "работа не принята", model }
    // Не по формату — вердикт не разобран: точка пропускается, а не гадаем.
    return { verdict: "unavailable", model }
  } catch (err) {
    deps.emit(run, { type: "llm-wait", deadlineAt: Date.now() + sLease.requestTimeoutMs, phase: "process" })
    if (!run.abort.signal.aborted) sLease.failure(err)
    return { verdict: "unavailable" }
  }
}
