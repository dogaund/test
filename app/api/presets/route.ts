import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { PRESETS } from "@/lib/mcp-hub/presets"
import { readUserPresets } from "@/lib/mcp-hub/sources/user-presets"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/** Lists available presets (заводские + пользовательские, ТЗ п.1.2a) and the active one. */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  // Имена живых серверов — для подсветки «серверов больше нет» в правилах пресета.
  const knownServers = new Set(manager.getSnapshot().servers.map((s) => s.name))
  const shape = (p: (typeof PRESETS)[number], source: "factory" | "user") => ({
    id: p.id,
    name: p.name,
    description: p.description,
    source,
    descriptionMode: p.descriptionMode,
    defaultRule: p.defaultRule,
    servers: Object.entries(p.servers).map(([name, rule]) => ({
      name,
      enabled: rule.enabled,
      tools: rule.tools,
      missing: !knownServers.has(name),
    })),
  })
  return NextResponse.json({
    active: manager.settings().activePreset,
    presets: [
      ...PRESETS.map((p) => shape(p, "factory")),
      ...readUserPresets().map((p) => shape(p, "user")),
    ],
  })
}

/** Applies a preset by id. Body: { preset: string } */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()

  let presetId: string
  try {
    const body = (await request.json()) as { preset?: string }
    presetId = body.preset ?? ""
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }

  try {
    await manager.applyPreset(presetId)
    return NextResponse.json(manager.getSnapshot())
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
