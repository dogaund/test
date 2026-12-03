import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { isDirectCall } from "@/lib/mcp-hub/delegate/types"

export const dynamic = "force-dynamic"

/**
 * GET /api/delegate/tasks/[id] — детали задачи (§3.3): контракт, этапы с
 * результатами верификации, артефакты, усечённый лог диалога воркера.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()
  // Д14: пул задач (§9) мог ещё не подняться с диска в свежем процессе —
  // без ожидания загрузки существующая задача отдавала бы 404.
  await service.ensureTasksLoaded()

  const task = service.getTask(id)
  if (!task) {
    return NextResponse.json({ error: `Задача "${id}" не найдена` }, { status: 404 })
  }

  return NextResponse.json({
    id: task.id,
    status: task.status,
    provider: task.provider,
    model: task.model, // тот же пропуск, что и в списке задач: модель терялась в проекции
    request: task.request,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    attempt: task.attempt,
    iterations: task.iterations,
    workerTokensIn: task.workerTokensIn,
    workerTokensOut: task.workerTokensOut,
    free: task.free,
    steps: task.steps,
    summary: task.summary,
    artifacts: task.artifacts,
    reason: task.reason,
    visionDowngraded: task.visionDowngraded,
    log: task.log,
    toolResultChars: task.toolResultChars,
    async: !task.sync,
    // Д68: см. проекцию списка — признак прямого обращения нужен и в деталях,
    // чтобы разбор задачи объяснял отсутствие ожидания лимита и failover.
    direct: isDirectCall(task),
    // Новые поля деталей (§I.2): эффективный бюджет, разложение экономии, brute.
    effectiveBudget: task.effectiveBudget ?? null,
    savedBreakdown: task.savedBreakdown ?? null,
    bruteAttempts: task.bruteAttempts ?? null,
    bruteWinner: task.bruteWinner ?? null,
    bruteIgnored: task.bruteIgnored ?? false,
    // ДЕ25: построчный отчёт о правках файлов для секции «Правки файлов» в UI.
    // Считается тем же кодом, что отдаётся заказчику в ответе задачи, поэтому
    // карточка в пуле и ответ делегата не могут разойтись.
    fileEdits: service.getTaskStatus(id)?.fileEdits ?? [],
  })
}

/**
 * DELETE /api/delegate/tasks/[id] — отменить задачу (§4/§9). Убивает in-flight
 * HTTP-запрос воркера (AbortController), статус переходит в `cancelled`.
 * Откатов побочных эффектов нет (см. ТЗ §9).
 */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  const ok = await service.cancelTask(id)
  if (!ok) {
    return NextResponse.json(
      { error: `Задача "${id}" не найдена или уже завершена` },
      { status: 404 },
    )
  }
  return NextResponse.json({ ok: true })
}
