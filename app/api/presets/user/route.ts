import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { writeActivePreset } from "@/lib/mcp-hub/config"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import {
  createUserPreset,
  deleteUserPreset,
  updateUserPreset,
  UserPresetError,
} from "@/lib/mcp-hub/sources/user-presets"
import type { Preset } from "@/lib/mcp-hub/presets"

export const dynamic = "force-dynamic"

/**
 * POST — создать пользовательский пресет (ТЗ п.1.2a).
 * Body: { preset: Preset без id } — обычное создание;
 *       { fromCurrent: true, name, description? } — «сохранить текущее состояние
 *       как пресет»: enabled-флаги и точные списки инструментов берутся из рантайма.
 */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()

  let body: { preset?: unknown; fromCurrent?: unknown; name?: unknown; description?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }

  try {
    if (body.fromCurrent === true) {
      if (typeof body.name !== "string" || body.name.trim() === "") {
        return NextResponse.json({ error: "Укажите имя пресета" }, { status: 400 })
      }
      // Снимок текущего состояния: галочки серверов + точные списки инструментов.
      const current = manager.buildCurrentPresetRules()
      const draft: Omit<Preset, "id"> = {
        name: body.name.trim(),
        description: typeof body.description === "string" ? body.description : "Сохранённое состояние хаба",
        descriptionMode: current.descriptionMode,
        defaultRule: { enabled: false, tools: "all" },
        servers: current.servers,
      }
      const created = createUserPreset(draft)
      return NextResponse.json({ created, presets: null })
    }

    if (typeof body.preset !== "object" || body.preset === null) {
      return NextResponse.json({ error: "Нужно поле preset (объект)" }, { status: 400 })
    }
    const created = createUserPreset(body.preset as Omit<Preset, "id"> & { id?: string })
    return NextResponse.json({ created })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const status = err instanceof UserPresetError ? 400 : 500
    return NextResponse.json({ error: message }, { status })
  }
}

/** PATCH — обновить свой пресет. Body: { id: string, patch: Partial<Preset> } */
export async function PATCH(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  let body: { id?: unknown; patch?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }
  if (typeof body.id !== "string" || typeof body.patch !== "object" || body.patch === null) {
    return NextResponse.json({ error: "Нужны поля id (строка) и patch (объект)" }, { status: 400 })
  }

  try {
    const updated = updateUserPreset(body.id, body.patch as Partial<Preset>)
    return NextResponse.json({ updated })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const status = err instanceof UserPresetError ? 400 : 500
    return NextResponse.json({ error: message }, { status })
  }
}

/** DELETE — удалить свой пресет. Body: { id: string } */
export async function DELETE(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()

  let body: { id?: unknown }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }
  if (typeof body.id !== "string") {
    return NextResponse.json({ error: "Нужно поле id (строка)" }, { status: 400 })
  }

  try {
    const existed = deleteUserPreset(body.id)
    if (!existed) return NextResponse.json({ error: `Пресет "${body.id}" не найден` }, { status: 404 })
    // Если удалили активный пресет — текущие настройки серверов не трогаем,
    // просто сбрасываем маркер активного пресета.
    if (manager.settings().activePreset === body.id) writeActivePreset(null)
    return NextResponse.json({ ok: true })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const status = err instanceof UserPresetError ? 400 : 500
    return NextResponse.json({ error: message }, { status })
  }
}
