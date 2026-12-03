import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { lookupModel } from "@/lib/mcp-hub/delegate/models-registry"

export const dynamic = "force-dynamic"

/**
 * Паспорт модели из реестра models.dev — автозаполнение полей паспорта
 * (контекст, макс. вывод, vision) при добавлении/редактировании модели в
 * настройках LLM-воркеров. Той же функцией пользуется нормализация конфига,
 * поэтому UI подставляет ровно то, что применится в рантайме.
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const params = new URL(request.url).searchParams
  const provider = params.get("provider")?.trim() ?? ""
  const model = params.get("model")?.trim() ?? ""
  if (!provider || !model) {
    return NextResponse.json({ error: "Нужны параметры provider и model" }, { status: 400 })
  }
  return NextResponse.json({ hit: lookupModel(provider, model) })
}
