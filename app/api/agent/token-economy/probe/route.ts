import {guardDashboardRequest} from '@/lib/mcp-hub/api-guard'
import {getHubManager} from '@/lib/mcp-hub/hub'
import {SUMMARY_INSTRUCTION,validateSummary} from '@/lib/mcp-hub/agent/token-economy'
export async function POST(request:Request) {
  const denied=await guardDashboardRequest(request);if(denied)return denied
  const service=getHubManager().getDelegateService()
  const lease=service.acquireAgentEndpoint('summary',700,null,{requireTools:false,maxOutputTokens:800})
  if(!lease)return Response.json({error:'SUMMARY выключен, пуст или недоступен по квотам'},{status:409})
  const started=Date.now()
  try {
    const completion=await lease.client.complete({messages:[{role:'system',content:SUMMARY_INSTRUCTION},{role:'user',content:JSON.stringify([{id:'user-1',role:'user',text:'Добавь переключатель. Тесты пока не запускай.'},{id:'assistant-1',role:'assistant',text:'Предлагаю сохранить настройку на сервере. Реализация не начата.'}])}],maxOutputTokens:Math.min(800,lease.maxOutputTokens),timeoutMs:30000,signal:AbortSignal.any([request.signal,AbortSignal.timeout(30000)])})
    lease.success({latencyMs:Date.now()-started,outputTokens:completion.usage.outputTokens})
    const text=validateSummary(completion.text,['user-1','assistant-1'],800)
    return Response.json({text,model:`${lease.providerId}/${lease.model}`,...completion.usage})
  }catch(error){lease.failure(error);return Response.json({error:error instanceof Error?error.message:String(error)},{status:400})}
}
