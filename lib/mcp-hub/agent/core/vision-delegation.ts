import type { CompleteOptions } from "../../delegate/llm-client"
import type { WorkerCompletion } from "../../protocol"
import { splitThinking } from "../session-utils"
import type { ActiveRun, EndpointLease, AgentEvent } from "../session-types"
import { MAX_VISION_DELEGATIONS, MAX_VISION_IMAGE_B64, VISION_VERIFY_PROMPT } from "../session-utils"
import { estimateTextTokens } from "../token-estimate"
import { imageDimsFromBase64, visionTokensFor } from "../image-dims"
import { recordRequest } from "../request-journal"

/**
 * ТЗ-АРХ-3 (§3.2.2): делегация распознавания скриншотов vision-модели пула —
 * вынесена из session.ts (бюджет строк KPI §3.0). Возвращает текст для
 * tool-результата (описание либо честную пометку о недоступности) и
 * обновлённый счётчик делегаций. НИКОГДА не бросает: ошибка распознавания —
 * не провал инструмента рабочей модели, ход должен жить.
 */
export interface VisionDelegationDeps {
  acquire: (pool: "worker" | "router" | "vision", tokens: number, forced: string | null, opts?: { requireVision?: boolean; requireTools?: boolean; maxOutputTokens?: number }) => EndpointLease | null
  emit: (run: ActiveRun, event: AgentEvent) => void
  /** Ауксилиарный LLM-вызов с учётом ревью/метрик (reviewedAuxiliaryCompletion сессии). */
  auxiliaryCompletion: (run: ActiveRun, lease: EndpointLease, options: CompleteOptions) => Promise<WorkerCompletion>
  logger: { warn: (message: string) => void }
}

export async function describeImagesViaVisionPool(
  deps: VisionDelegationDeps,
  run: ActiveRun,
  images: Array<{ data: string; mimeType?: string }>,
  poolMode: "worker" | "router",
  delegationsUsed: number,
): Promise<{ text: string; delegationsUsed: number; model?: string }> {
  if (delegationsUsed >= MAX_VISION_DELEGATIONS) {
    return { text: "[изображение: лимит визуальных проверок за ход исчерпан]", delegationsUsed }
  }
  const fit = images.filter((img) => img.data.length <= MAX_VISION_IMAGE_B64)
  if (fit.length === 0) {
    return { text: "[изображение: слишком большое для распознавания]", delegationsUsed }
  }
  const promptTokens =
    estimateTextTokens(VISION_VERIFY_PROMPT) +
    fit.reduce((n, img) => n + visionTokensFor(imageDimsFromBase64(img.data)), 0)
  // Один повтор через другую аренду: первый 429/5xx не должен лишать ход
  // зрения — но и бесконечно жечь vision-квоту на одном скриншоте нельзя.
  for (let attempt = 0; attempt < 2; attempt++) {
    // Сначала выделенный пул VISION (оператор явно выбрал «глаза»); если он
    // выключен/пуст (сервис вернул null) — мягкий откат на vision-модели
    // пула режима, как было до появления пула VISION.
    const vLease =
      deps.acquire("vision", promptTokens, null, { requireVision: true }) ??
      deps.acquire(poolMode, promptTokens, null, { requireVision: true })
    if (!vLease) {
      return { text: "[изображение: распознавание недоступно — в пуле нет vision-моделей]", delegationsUsed }
    }
    try {
      vLease.noteStart()
      const t0 = Date.now()
      // Vision-запрос — такой же LLM-вызов с таким же requestTimeoutMs:
      // без llm-wait UI показывал безликое «обрабатывает результаты…» без
      // отсчёта (живой случай: 2:35 «обработки» — это думала vision-модель).
      deps.emit(run, {
        type: "llm-wait",
        deadlineAt: t0 + vLease.requestTimeoutMs,
        model: `${vLease.providerId}/${vLease.model} (vision)`,
      })
      const completion = await deps.auxiliaryCompletion(run, vLease, {
        onRequestBody: body => { try { recordRequest(run.chatId, vLease.providerId, vLease.model, body, {runId:run.runId, revision:run.reviewRevision ?? run.prepared?.revision, reason:"Распознавание изображения"}) } catch (error) { deps.logger.warn(String(error)) } },
        messages: [
          {
            role: "user",
            content: VISION_VERIFY_PROMPT,
            images: fit.map((img) => ({ mimeType: img.mimeType ?? "image/png", data: img.data })),
          },
        ],
        signal: run.abort.signal,
        maxOutputTokens: Math.min(vLease.maxOutputTokens, 2048),
      })
      // Vision-ответ получен — возвращаемся в фазу обработки результатов
      // рабочего хода: обратный отсчёт её сторожевого срока, не секундомер.
      deps.emit(run, {
        type: "llm-wait",
        deadlineAt: Date.now() + vLease.requestTimeoutMs,
        phase: "process",
      })
      vLease.success({
        latencyMs: Date.now() - t0,
        genMs: completion.timing.genMs,
        ttftMs: completion.timing.ttftMs,
        outputTokens: completion.usage.outputTokens,
      })
      const desc = splitThinking(completion.text).text.trim()
      if (!desc) continue
      const model = `${vLease.providerId}/${vLease.model}`
      return {
        text: `[визуальное описание от ${model}]: ${desc}`,
        delegationsUsed: delegationsUsed + 1,
        model,
      }
    } catch (err) {
      // И на пути ошибки vision-запроса — обратно в фазу обработки со
      // сторожевым сроком (иначе отсчёт застрял бы до следующего llm-wait).
      deps.emit(run, {
        type: "llm-wait",
        deadlineAt: Date.now() + vLease.requestTimeoutMs,
        phase: "process",
      })
      if (run.abort.signal.aborted) break
      // Откат ротации для vision-модели (429/5xx учитываются штатно);
      // повторная аренда на второй попытке выберет другой эндпоинт.
      vLease.failure(err)
    }
  }
  return { text: "[изображение: распознавание не удалось — vision-модели пула недоступны]", delegationsUsed }
}
