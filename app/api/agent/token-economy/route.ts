import {guardDashboardRequest} from '@/lib/mcp-hub/api-guard'
import { writeTokenEconomy } from '@/lib/mcp-hub/config'
import { readHubUserSettings } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
// ARCH6 §4.4 / ARCH7 7.6b: пресет и переопределения — через policy/settings-view (не resolveTokenEconomy).
import { applyEconomyPatch, EconomyPatchError, economySettingsView } from '@/lib/mcp-hub/agent/core/policy/settings-view'
import {economyTotals} from '@/lib/mcp-hub/agent/token-economy-store'
import {getHubManager} from '@/lib/mcp-hub/hub'
export const dynamic='force-dynamic'
export async function GET(request:Request) {
  const denied=await guardDashboardRequest(request);if(denied)return denied
  const pool=getHubManager().getDelegateService().listPoolsPublic().find(p=>p.role==='summary')
  const view=economySettingsView(readHubUserSettings().tokenEconomy)
  return Response.json({profile:view.profile,preset:view.preset,presets:view.presets,knobs:view.knobs,poolStatus:!pool?.enabled?'выключен':!pool.endpointCount?'не настроен':!pool.usableCount?'ожидает квоту или доступные модели':'готов',totals:economyTotals()},{headers:{'Cache-Control':'no-store'}})
}
export async function PATCH(request:Request) {
  const denied=await guardDashboardRequest(request);if(denied)return denied
  try {
    const body=await request.json()
    const profile=applyEconomyPatch(readHubUserSettings().tokenEconomy,body);writeTokenEconomy(profile)
    return Response.json({profile})
  }catch(error){return Response.json({error:error instanceof Error?error.message:String(error)},{status:error instanceof EconomyPatchError?error.status:400})}
}
