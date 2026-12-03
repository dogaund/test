import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/** Максимальный размер импортируемого файла БД (защита от случайного мусора). */
const MAX_IMPORT_BYTES = 512 * 1024 * 1024

/**
 * Экспорт/импорт базы состояния делегирования (SQLite): стата проб, EWMA
 * скоростей, квоты, журнал событий и годовые роллапы. Позволяет переносить
 * накопленную статистику между развёртываниями проекта.
 *
 *   GET  /api/delegate/state → скачать консистентный снапшот .db
 *   POST /api/delegate/state → загрузить снапшот (multipart, поле "file")
 */

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const persistence = manager.getDelegateService().getPersistence()

  try {
    const buffer = await persistence.exportSnapshot()
    const stamp = new Date().toISOString().slice(0, 10)
    return new NextResponse(new Uint8Array(buffer), {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="delegate-state-${stamp}.db"`,
        "Content-Length": String(buffer.length),
        "Cache-Control": "no-store",
      },
    })
  } catch (err) {
    return NextResponse.json(
      { error: `экспорт БД не удался: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500 },
    )
  }
}

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  let file: File | null = null
  try {
    const form = await request.formData()
    const candidate = form.get("file")
    if (candidate instanceof File) file = candidate
  } catch {
    // не multipart — ответим ниже
  }
  if (!file) {
    return NextResponse.json({ error: 'ожидается multipart/form-data с полем "file" (.db)' }, { status: 400 })
  }
  if (file.size === 0 || file.size > MAX_IMPORT_BYTES) {
    return NextResponse.json({ error: "файл пуст или превышает лимит 512 МБ" }, { status: 400 })
  }

  const manager = getHubManager()
  manager.ensureStarted()
  const service = manager.getDelegateService()

  try {
    const buffer = Buffer.from(await file.arrayBuffer())
    service.getPersistence().importSnapshot(buffer)
    // Обязательно: иначе флаш до-импортного состояния из памяти перетрёт файл.
    service.reloadStateFromDb()
    return NextResponse.json({ ok: true, bytes: buffer.length })
  } catch (err) {
    return NextResponse.json(
      { error: `импорт БД не удался: ${err instanceof Error ? err.message : String(err)}` },
      { status: 400 },
    )
  }
}
