import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { factoryServerNames } from "@/lib/mcp-hub/config"
import { testConnection, tryCliTool } from "@/lib/mcp-hub/sources/test-connection"
import {
  readUserServers,
  validateUserServer,
  UserServerValidationError,
} from "@/lib/mcp-hub/sources/user-servers"
import type { CliToolConfig, ServerConfig } from "@/lib/mcp-hub/types"

export const dynamic = "force-dynamic"

/**
 * POST — тестовое подключение НЕсохранённого конфига (ТЗ п.2.2): валидация →
 * временный запуск → пошаговый отчёт (spawn/handshake/tools/tokens). Процесс
 * убивается всегда. Body: { name: string, config: ServerConfig }
 * Или пробный запуск одного cli-инструмента: { tryTool: CliToolConfig, args: {} }
 */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  let body: { name?: unknown; config?: unknown; tryTool?: unknown; args?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }

  // Режим «попробовать один cli-инструмент» из формы.
  if (body.tryTool !== undefined) {
    if (typeof body.tryTool !== "object" || body.tryTool === null) {
      return NextResponse.json({ error: "tryTool должен быть объектом инструмента" }, { status: 400 })
    }
    const result = await tryCliTool(
      body.tryTool as CliToolConfig,
      (typeof body.args === "object" && body.args !== null ? body.args : {}) as Record<string, unknown>,
    )
    return NextResponse.json(result)
  }

  if (typeof body.name !== "string" || typeof body.config !== "object" || body.config === null) {
    return NextResponse.json({ error: "Нужны поля name (строка) и config (объект)" }, { status: 400 })
  }

  try {
    // Валидируем так же, как при сохранении, но НЕ сохраняем. allowExisting —
    // тест доступен и при редактировании существующего сервера.
    const validated = validateUserServer(
      body.name,
      body.config as Partial<ServerConfig>,
      factoryServerNames(),
      Object.keys(readUserServers()),
      { allowExisting: true },
    )
    const result = await testConnection(validated)
    return NextResponse.json(result)
  } catch (err) {
    if (err instanceof UserServerValidationError) {
      return NextResponse.json(
        { ok: false, stages: [{ id: "spawn", title: "Валидация конфига", ok: false, error: err.message }] },
        { status: 200 },
      )
    }
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
