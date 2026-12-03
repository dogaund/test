import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { factoryServerNames } from "@/lib/mcp-hub/config"
import {
  readUserServers,
  renameUserServer,
  updateUserServer,
  deleteUserServer,
  UserServerValidationError,
} from "@/lib/mcp-hub/sources/user-servers"
import { deleteServerOverrides, renameServerOverrides } from "@/lib/mcp-hub/sources/tool-overrides"
import { deleteServerMetrics, renameServerMetrics } from "@/lib/mcp-hub/sources/server-metrics"
import type { ServerConfig } from "@/lib/mcp-hub/types"

export const dynamic = "force-dynamic"

/**
 * PATCH — обновить пользовательский сервер (ТЗ п.3.3): полная замена конфига,
 * опционально с переименованием (newName). Секретные значения "•••" в env/headers
 * означают «оставить как было» — реальное значение подставляется из хранимого конфига.
 * Body: { config: ServerConfig, newName?: string }
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { name } = await params
  const manager = getHubManager()
  manager.ensureStarted()

  let body: { config?: unknown; newName?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }
  if (typeof body.config !== "object" || body.config === null) {
    return NextResponse.json({ error: "Нужно поле config (объект)" }, { status: 400 })
  }
  if (body.newName !== undefined && typeof body.newName !== "string") {
    return NextResponse.json({ error: "newName должен быть строкой" }, { status: 400 })
  }

  try {
    const stored = readUserServers()[name]
    if (!stored) {
      return NextResponse.json({ error: `Сервер "${name}" не найден среди пользовательских` }, { status: 404 })
    }
    const incoming = body.config as Partial<ServerConfig>
    // «•••» в секретных полях = не менять значение (ТЗ п.4.7).
    const restoreMasked = (
      record: Record<string, string> | undefined,
      storedRecord: Record<string, string> | undefined,
    ): Record<string, string> | undefined => {
      if (!record) return record
      return Object.fromEntries(
        Object.entries(record).map(([k, v]) => [k, v === "•••" ? (storedRecord?.[k] ?? v) : v]),
      )
    }
    const merged: Partial<ServerConfig> = {
      ...incoming,
      env: restoreMasked(incoming.env, stored.env),
      headers: restoreMasked(incoming.headers, stored.headers),
    }

    updateUserServer(name, merged, factoryServerNames())

    const newName = typeof body.newName === "string" ? body.newName.trim() : ""
    if (newName !== "" && newName !== name) {
      // Переименование — одна «транзакция» (ТЗ п.4.3): запись + оверрайды +
      // метрики + рантайм переезжают под новым именем.
      renameUserServer(name, newName, factoryServerNames())
      renameServerOverrides(name, newName)
      renameServerMetrics(name, newName)
      await manager.removeServer(name)
      await manager.upsertServer(newName)
    } else {
      await manager.upsertServer(name)
    }
    return NextResponse.json(manager.getSnapshot())
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const status = err instanceof UserServerValidationError ? 400 : 500
    return NextResponse.json({ error: message }, { status })
  }
}

/** DELETE — удалить пользовательский сервер с каскадной чисткой (ТЗ п.3.4). */
export async function DELETE(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { name } = await params
  const manager = getHubManager()
  manager.ensureStarted()

  try {
    const existed = deleteUserServer(name)
    if (!existed) {
      return NextResponse.json({ error: `Сервер "${name}" не найден среди пользовательских` }, { status: 404 })
    }
    // Каскад: процесс, оверрайды, метрики, настройки инструментов.
    await manager.removeServer(name)
    deleteServerOverrides(name)
    deleteServerMetrics(name)
    try {
      manager.setToolSettings(name, null)
    } catch {
      // Настроек могло не быть — не ошибка.
    }
    return NextResponse.json(manager.getSnapshot())
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
