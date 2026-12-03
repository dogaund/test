import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * PATCH /api/llm-providers/[id] — частичное обновление полей провайдера (§4),
 * в т.ч. мгновенные тумблеры `enabled` / `freeTokens` из UI. Патч сливается с
 * текущей записью и валидируется целиком через upsert. Если в патче пришёл иной
 * `id`, провайдер переименовывается (ссылки в пулах переносятся автоматически).
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  const existing = service.getConfig().providers.find((p) => p.id === id)
  if (!existing) {
    return NextResponse.json({ error: `Провайдер "${id}" не найден` }, { status: 404 })
  }

  let patch: Record<string, unknown>
  try {
    patch = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }

  if (Object.prototype.hasOwnProperty.call(patch, "useProxy") && typeof patch.useProxy !== "boolean") {
    return NextResponse.json({ error: "useProxy должен быть true или false" }, { status: 400 })
  }

  // Переименование: если в патче пришёл иной id — сперва переносим провайдера
  // (и все ссылки на него в пулах) на новый slug, дальше работаем уже с ним.
  let currentId = id
  const nextId = typeof patch.id === "string" ? patch.id.trim() : id
  if (nextId && nextId !== id) {
    const renamed = service.renameProvider(id, nextId)
    if (!renamed.ok) {
      return NextResponse.json({ error: renamed.error }, { status: 400 })
    }
    currentId = nextId
  }

  const base = service.getConfig().providers.find((p) => p.id === currentId) ?? existing

  // Сливаем остальные поля патча поверх текущей записи под актуальным id.
  const merged: Record<string, unknown> = {
    ...base,
    ...patch,
    id: currentId,
    capabilities: { ...base.capabilities, ...((patch.capabilities as object) ?? {}) },
    limits: { ...base.limits, ...((patch.limits as object) ?? {}) },
    pricing: { ...base.pricing, ...((patch.pricing as object) ?? {}) },
  }

  // Первичная модель (`model`) — страховка normalizeModels: она ВСЕГДА
  // возвращается в models[]. Если патч удалил из списка ту модель, что была
  // первичной (напр. пользователь удаляет ровно её), а поле `model` осталось
  // прежним — модель молча вернётся, и удаление «не сработает». Поэтому при
  // обновлении списка переносим первичную на первую из оставшихся.
  if (Array.isArray(patch.models)) {
    const ids = patch.models
      .map((m) => (typeof m === "string" ? m.trim() : ((m as Record<string, unknown>)?.id as string)?.trim()))
      .filter((s): s is string => !!s)
    if (typeof merged.model === "string" && !ids.includes(merged.model)) {
      merged.model = ids[0] ?? ""
    }
  }

  const result = service.upsertProvider(merged)
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 })
  }
  return NextResponse.json({ provider: result.provider })
}

/**
 * DELETE /api/llm-providers/[id] — удалить провайдера (§4). In-flight задачи
 * этого провайдера доводятся планировщиком; новые ему не назначаются.
 */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { id } = await params
  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  const ok = service.deleteProvider(id)
  if (!ok) {
    return NextResponse.json({ error: `Провайдер "${id}" не найден` }, { status: 404 })
  }
  return NextResponse.json({ ok: true })
}
