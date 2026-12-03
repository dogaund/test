import { BETA } from "./anthropic-betas"
import type { LLMProvider, ProviderModel } from '../types'
import { resolveApiKey, readProvidersConfig, writeProvidersConfig } from '../providers-config'
import { llmApiFetch } from '../llm-api-proxy'
import { chatGptAccess } from '../chatgpt-auth'
const flights = new Map<string,Promise<void>>()
const retryAfter = new Map<string, number>()
const record = (value: unknown): Record<string,unknown> => value && typeof value==='object' ? value as Record<string,unknown> : {}
const supported = (value: unknown) => value===true || record(value).supported===true
export function persistContextModel(provider: LLMProvider, patch: Partial<ProviderModel>): void {
  const current=provider.models?.find(model=>model.id===provider.model)
  if(current)Object.assign(current,patch)
  try {
    const config=readProvidersConfig(), model=config.providers.find(candidate=>candidate.id===provider.id)?.models.find(candidate=>candidate.id===provider.model)
    if(model){Object.assign(model,patch);writeProvidersConfig(config)}
  }catch(error){console.warn(`[context] event=capability-save-failed error=${String(error)}`)}
}
export async function refreshContextModel(provider: LLMProvider, signal?: AbortSignal): Promise<void> {
  if(!provider.baseUrl || !provider.models?.length)return
  const model=provider.models.find(model=>model.id===provider.model)
  if(!model || Date.now()-(model.contextCapabilitiesCheckedAt??0)<86400000)return
  const host=new URL(provider.baseUrl).hostname
  if(host!=='api.anthropic.com' && provider.accountAuth!=='chatgpt')return
  const key=`${provider.id}:${provider.model}`
  if ((retryAfter.get(key) ?? 0) > Date.now()) return
  if(flights.has(key))return flights.get(key)
  const flight=(async()=>{
    const timeout=AbortSignal.any([signal??new AbortController().signal,AbortSignal.timeout(10000)])
    if(host==='api.anthropic.com') {
      const apiKey=resolveApiKey(provider)
      if(!apiKey)return
      const response=await llmApiFetch(`${provider.baseUrl.replace(/\/v1\/?$/,'')}/v1/models/${encodeURIComponent(provider.model)}`,{headers:{'x-api-key':apiKey,'anthropic-version':'2026-10-21','anthropic-beta':BETA.onDemand},signal:timeout},provider.useProxy!==false)
      if(!response.ok)throw new Error(`Models API HTTP ${response.status}`)
      const capabilities=record(record(await response.json()).capabilities), management=record(capabilities.context_management)
      const patch:Partial<ProviderModel>={contextCapabilitiesCheckedAt:Date.now(),serverCompaction:supported(capabilities.compaction)?'anthropic-on-demand':supported(management.compact_20260112)?'anthropic-threshold':null,toolClearing:supported(management.clear_tool_uses_20250919),thinkingClearing:supported(management.clear_thinking_20251015),exactCount:'count_tokens'}
      persistContextModel(provider,patch)
      provider.capabilities.contextManagement={...provider.capabilities.contextManagement,toolClearing:patch.toolClearing,thinkingClearing:patch.thinkingClearing}
      return
    }
    const auth=await chatGptAccess(provider.useProxy!==false)
    const headers:Record<string,string>={'content-type':'application/json',authorization:`Bearer ${auth.token}`,originator:'mcp-hub',...(auth.accountId?{'ChatGPT-Account-Id':auth.accountId}:{})}
    const body={model:provider.model,input:[{role:'user',content:'Reply OK.'}],store:false,stream:true,max_output_tokens:64,context_management:[{type:'compaction',compact_threshold:50000}]}
    const response=await llmApiFetch('https://chatgpt.com/backend-api/codex/responses',{method:'POST',headers,body:JSON.stringify(body),signal:timeout},provider.useProxy!==false)
    if(response.ok){await response.body?.cancel();persistContextModel(provider,{serverCompaction:'openai-inline',contextCapabilitiesCheckedAt:Date.now()});return}
    const error=await response.text()
    if(![400,404,422].includes(response.status) || !/context_management|unsupported|unknown.parameter|not.found/i.test(error))throw new Error(`Compaction probe HTTP ${response.status}`)
    const compact=await llmApiFetch('https://chatgpt.com/backend-api/codex/responses/compact',{method:'POST',headers,body:JSON.stringify({model:provider.model,input:body.input}),signal:timeout},provider.useProxy!==false)
    if(compact.ok){await compact.body?.cancel();persistContextModel(provider,{serverCompaction:'openai-endpoint',contextCapabilitiesCheckedAt:Date.now()})}
    else if([400,404,422].includes(compact.status)){await compact.body?.cancel();persistContextModel(provider,{serverCompaction:null,contextCapabilitiesCheckedAt:Date.now()})}
    else {await compact.body?.cancel();throw new Error(`Compact probe HTTP ${compact.status}`)}
  })().catch(error=>{if (!signal?.aborted) { retryAfter.set(key,Date.now()+600000); if(retryAfter.size>1000)retryAfter.delete(retryAfter.keys().next().value!) } if(!signal?.aborted)console.warn(`[context] event=capability-probe-failed model=${provider.model} error=${String(error)}`)}).finally(()=>flights.delete(key))
  flights.set(key,flight)
  return flight
}
