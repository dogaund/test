import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { createPluginFromTemplate, pluginsRootDir } from "@/lib/mcp-hub/sources/plugin-source"

export const dynamic = "force-dynamic"

/**
 * POST — создать шаблон плагина (ТЗ п.4.4): папка .mcp-hub/plugins/<name>/ с
 * manifest.json и index.mjs с definePlugin и одним примерным инструментом.
 * Body: { name: string }
 */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  let body: { name?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }
  if (typeof body.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(body.name)) {
    return NextResponse.json(
      { error: "Имя плагина: строчные латинские буквы, цифры и дефис" },
      { status: 400 },
    )
  }

  try {
    const dir = createPluginFromTemplate(body.name)
    return NextResponse.json({ ok: true, dir, pluginPath: body.name, root: pluginsRootDir() })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
