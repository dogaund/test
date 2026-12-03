import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import type { ToolSettings } from "@/lib/mcp-hub/types"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * PATCH — updates per-server tool settings (checkbox allowlist and/or
 * per-tool description overrides). Persisted to mcp-servers.json.
 * Body: { enabledTools?: string[] | null, descriptions?: Record<string,string> }
 * Pass null for both to reset the server to defaults.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ name: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { name } = await params
  const manager = getHubManager()
  manager.ensureStarted()

  let body: { enabledTools?: unknown; descriptions?: unknown; resultLimits?: unknown; reset?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }

  try {
    if (body.reset === true) {
      manager.setToolSettings(name, null)
      return NextResponse.json(manager.getSnapshot())
    }

    // Start from the persisted settings so a PATCH of only enabledTools
    // doesn't wipe description overrides (and vice versa)
    const existing = manager.settings().toolSettings[name] ?? {}
    const settings: ToolSettings = { ...existing }

    if (body.enabledTools !== undefined) {
      if (body.enabledTools === null) {
        settings.enabledTools = null
      } else if (Array.isArray(body.enabledTools) && body.enabledTools.every((t) => typeof t === "string")) {
        settings.enabledTools = body.enabledTools
      } else {
        return NextResponse.json({ error: "enabledTools должен быть массивом строк или null" }, { status: 400 })
      }
    }

    if (body.descriptions !== undefined) {
      if (
        typeof body.descriptions !== "object" ||
        body.descriptions === null ||
        Array.isArray(body.descriptions) ||
        !Object.values(body.descriptions).every((v) => typeof v === "string")
      ) {
        return NextResponse.json({ error: "descriptions должен быть объектом строк" }, { status: 400 })
      }
      // Drop empty overrides so they don't bloat the config file
      settings.descriptions = Object.fromEntries(
        Object.entries(body.descriptions as Record<string, string>).filter(([, v]) => v.trim() !== ""),
      )
    }

    if (body.resultLimits !== undefined) {
      if (
        typeof body.resultLimits !== "object" ||
        body.resultLimits === null ||
        Array.isArray(body.resultLimits) ||
        !Object.values(body.resultLimits).every((v) => v === null || (typeof v === "number" && Number.isFinite(v)))
      ) {
        return NextResponse.json(
          { error: "resultLimits должен быть объектом вида { tool: число | null }" },
          { status: 400 },
        )
      }
      // Normalize: numbers <= 0 mean "unlimited" → store as null (explicit override)
      settings.resultLimits = Object.fromEntries(
        Object.entries(body.resultLimits as Record<string, number | null>).map(([k, v]) => [
          k,
          v !== null && v > 0 ? Math.floor(v) : null,
        ]),
      )
    }

    manager.setToolSettings(name, settings)
    return NextResponse.json(manager.getSnapshot())
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: message }, { status: 404 })
  }
}
