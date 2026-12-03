import { conditionalJson } from "@/lib/mcp-hub/http-json"

import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { isDirectCall, type TaskStatus } from "@/lib/mcp-hub/delegate/types"

export const dynamic = "force-dynamic"

const KNOWN_STATUSES: TaskStatus[] = [
  "queued",
  "running",
  "verifying",
  "done",
  "failed",
  "escalated",
  "cancelled",
]

/**
 * GET /api/delegate/tasks — пул задач для UI (§3.3/§4). Поддерживает фильтр
 * ?status=. Отдаём компактную проекцию (без полного лога воркера — он тянется
 * в деталях задачи), чтобы SWR-поллинг был дешёвым.
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()
  // §9: без этого свежий процесс отдал бы пустой пул, хотя задачи сохранены.
  await service.ensureTasksLoaded()

  const url = new URL(request.url)
  const statusParam = url.searchParams.get("status")
  const status = statusParam && (KNOWN_STATUSES as string[]).includes(statusParam)
    ? (statusParam as TaskStatus)
    : undefined

  const tasks = service.listTasks(status ? { status } : undefined).map((t) => ({
    id: t.id,
    status: t.status,
    provider: t.provider,
    // Модель ротатор пишет в задачу (см. noteUsage), но проекция её теряла —
    // поэтому в пуле было видно только «nvidia», и понять, не задёргана ли одна
    // модель в лимиты, по UI было нельзя. Замер: 20 задач дали 4 разные модели,
    // а в окне все выглядели одинаково.
    model: t.model,
    task: t.request.task,
    createdAt: t.createdAt,
    startedAt: t.startedAt,
    finishedAt: t.finishedAt,
    attempt: t.attempt,
    iterations: t.iterations,
    workerTokens: t.workerTokensIn + t.workerTokensOut,
    free: t.free,
    stepsTotal: t.request.steps?.length ?? 0,
    stepsVerified: t.steps.filter((s) => s.status === "verified").length,
    visionDowngraded: t.visionDowngraded,
    reason: t.reason,
    async: !t.sync,
    // Д68: прямые обращения идут МИМО удержаний пула, но в пуле задач обязаны
    // быть видны как все прочие — иначе целый класс задач пропадал бы из панели.
    // Лейбл «direct» объясняет, почему у такой задачи нет ни ожидания лимита,
    // ни failover: пара названа явно, распределять между парами нечего.
    direct: isDirectCall(t),
    // Механика оркестрации: заказчику она не видна (формат ответа delegate
    // неизменен), но оператору нужна — иначе непонятно, почему у задачи вдвое
    // больше токенов и кто из пулов её вёл.
    routed: t.routed === true,
    workerCalls: t.workerCalls ?? 0,
    // Число реально работавших воркеров: один вызов инструмента может нести
    // несколько подзадач, поэтому оно не равно workerCalls.
    workerSubtasks: t.workerSubtasks ?? 0,
    // Заполнено, когда ROUTER включён, но кандидатов не нашлось: объясняет,
    // почему задача ушла напрямую к воркерам вместо оркестратора.
    routerDowngradeReason: t.routerDowngradeReason,
    // Для подзадач — id оркестратора: отличает работу воркера по поручению
    // роутера от прямого обращения заказчика.
    parentTaskId: t.parentTaskId,
  }))

  return conditionalJson(request, { tasks })
}
