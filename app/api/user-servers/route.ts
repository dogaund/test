import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { factoryServerNames } from "@/lib/mcp-hub/config"
import {
  createUserServer,
  maskSecrets,
  readUserServers,
  UserServerValidationError,
} from "@/lib/mcp-hub/sources/user-servers"
import type { ServerConfig } from "@/lib/mcp-hub/types"

export const dynamic = "force-dynamic"

/** Секреты в GET маскируются (ТЗ п.4.7): значения секретных ключей не возвращаются. */
function maskedConfig(config: ServerConfig): ServerConfig {
  return {
    ...config,
    env: maskSecrets(config.env, config.secretEnvKeys),
    headers: maskSecrets(config.headers, config.secretHeaderKeys),
  }
}

/** GET — список пользовательских серверов (полный конфиг, секреты замаскированы). */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const servers = readUserServers()
  return NextResponse.json({
    servers: Object.fromEntries(Object.entries(servers).map(([name, config]) => [name, maskedConfig(config)])),
    factoryNames: factoryServerNames(),
  })
}

/**
 * POST — создать пользовательский сервер (ТЗ п.2.3): запись в user-servers.json
 * и горячий запуск только этого сервера. Body: { name: string, config: ServerConfig }
 */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()

  let body: { name?: unknown; config?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }
  if (typeof body.name !== "string" || typeof body.config !== "object" || body.config === null) {
    return NextResponse.json({ error: "Нужны поля name (строка) и config (объект)" }, { status: 400 })
  }

  try {
    createUserServer(body.name, body.config as Partial<ServerConfig>, factoryServerNames())
    // Горячее применение: поднимаем только этот сервер, остальные не трогаем.
    await manager.upsertServer(body.name)
    return NextResponse.json(manager.getSnapshot())
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const status = err instanceof UserServerValidationError ? 400 : 500
    return NextResponse.json({ error: message }, { status })
  }
}
