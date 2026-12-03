/**
 * Модели пула агента для селектора в composer.
 *
 * GET ?projectId=… → { models: Array<{ id, vision, available, reason, readyAt }>, role, poolError }
 *  - id: уникальные «providerId/modelId» пула проекта (Воркер или Роутер —
 *    по settings.poolMode проекта);
 *  - vision: нужен селектору, чтобы блокировать модели без поддержки картинок,
 *    когда к сообщению приложено изображение.
 *
 * Прогноза авто-выбора здесь больше нет: он не совпадал с фактическим выбором
 * хода (случайность стратегий + лимиты считаются при отправке) и вводил в
 * заблуждение в подписи auto.
 */

import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { getProject } from "@/lib/mcp-hub/agent/store"

export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const projectId = new URL(request.url).searchParams.get("projectId")
  if (!projectId) return NextResponse.json({ error: "нужен параметр projectId" }, { status: 400 })
  const project = getProject(projectId)
  if (!project) return NextResponse.json({ error: `проект не найден: ${projectId}` }, { status: 404 })

  try {
    const service = getHubManager().getDelegateService()
    // В режиме «Надзиратель» работу ведёт воркер — селектор пинит модель
    // именно рабочего пула; надзирающая модель из ROUTER не пинится вовсе.
    const role = project.settings.poolMode === "supervisor" ? "worker" : project.settings.poolMode
    return NextResponse.json({
      models: service.listAgentModels(role),
      role,
      poolError: service.agentPoolDisabledMessage(role),
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
