import type { ProviderCapabilities } from "../delegate/types"
export type ContextStrategy = 'local' | 'anthropic-on-demand' | 'anthropic-threshold' | 'openai-responses'
export function endpointPhysicalCapabilities(baseUrl: string, window: number): Partial<ProviderCapabilities> {
  const host=new URL(baseUrl).hostname
  if(host==='api.openai.com' || host==='chatgpt.com')return {}
  if(host!=='api.anthropic.com')return {}
  // Source: https://platform.claude.com/docs/en/api/overview (verified 2026-11-07).
  return {maxRequestBytes:128*1024**2,images:{maxCount:window<=200000?100:600},contextManagement:{beta:'context-management-2025-06-27'}}
}
