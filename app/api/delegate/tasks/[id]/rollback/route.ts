import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * POST /api/delegate/tasks/[id]/rollback — ДЕ25: откатить ВСЕ правки файлов,
 * сделанные задачей, к байтам до её первого write.
 *
 * Поверхность для кнопки «Откатить» в карте пула и для curl-строки, которую
 * делегат отдаёт в поле `rollback` своего ответа. Логику не дублирует: зовёт тот
 * же `service.rollbackTask`, что и native-инструмент `rollback_edits`, поэтому
 * идемпотентность и трактовка исходов у обеих поверхностей совпадают.
 *
 * Ответ 200 даже когда ни один файл не восстановлен: «не откатилось, потому что
 * файл изменён снаружи» — это нормальный исход работы safety-valve, а не сбой
 * запроса. Разбираться в деталях следует по массиву `files`.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()
  // Д14: в свежем процессе пул задач мог ещё не подняться с диска — без
  // ожидания живая задача получила бы 404 вместо отката.
  await service.ensureTasksLoaded()

  const outcome = service.rollbackTask(id)
  if (!outcome) {
    // Задачи в пуле нет — значит и её каталог снапшотов уже удалён вытеснением
    // (см. onEvict). Честно говорим, что откатывать физически нечем.
    return NextResponse.json(
      { error: `Задача "${id}" не найдена в пуле: снапшоты удалены вместе с ней, откат недоступен` },
      { status: 404 },
    )
  }

  return NextResponse.json({ ok: true, ...outcome })
}
