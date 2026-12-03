import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { capabilityProfile } from "@/lib/mcp-hub/delegate/capabilities/profile"
import { cacheStatus } from "@/lib/mcp-hub/delegate/capabilities/cache-policy"
import { learnedEntry, resetLearned } from "@/lib/mcp-hub/delegate/capabilities/learned-store"
import { resolvedPricing } from "@/lib/mcp-hub/delegate/pricing"
export const dynamic = "force-dynamic"
async function providerFor(request: Request, params: Promise<{ id: string }>) {
  const denied = await guardDashboardRequest(request)
  if (denied) return { denied }
  const { id } = await params, manager = getHubManager()
  manager.ensureStarted()
  const provider = manager.getDelegateService().getConfig().providers.find(item => item.id === id)
  if (!provider) return { denied: NextResponse.json({ error: "Провайдер не найден" }, { status: 404 }) }
  return { provider }
}
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const result = await providerFor(request, params)
  if (result.denied) return result.denied
  const provider = result.provider!
  return NextResponse.json({ promptCaching: provider.promptCaching ?? "auto", modelsDev: provider.capabilities.modelsDev ?? "auto", models: provider.models.map(model => {
    const view = { ...provider, model: model.id }, learned = learnedEntry(view)
    return { model: model.id, profile: capabilityProfile(view), cache: cacheStatus(view), pricing: resolvedPricing(view), checkedAt: Object.fromEntries(Object.entries(learned.fields).map(([key, value]) => [key, value.checkedAt])), retries: learned.retries }
  }) }, { headers: { "Cache-Control": "no-store" } })
}
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const result = await providerFor(request, params)
  if (result.denied) return result.denied
  resetLearned(result.provider!.id)
  return NextResponse.json({ ok: true })
}
