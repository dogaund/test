/** ARCH5 §4.3: wall-clock микробенчмарк лестницы (5 × 1000 сообщений) — вне PR-прогона, `pnpm test:stress`. */
import {expect,it} from 'vitest'
import {estimatedMessageTokens} from '@/lib/mcp-hub/agent/context-budget'
import {compactPhysically} from '@/lib/mcp-hub/agent/physical-compaction'
import type {ChatMessage} from '@/lib/mcp-hub/delegate/llm-client'
it.each([1,2,3,4,5])('compacts 1000 messages within 100ms CPU, sample %s',sample=>{
  const messages:ChatMessage[]=[{role:'system',content:'system'},{role:'user',content:'task'},...Array.from({length:499},(_,i)=>[{role:'assistant' as const,content:'',toolCalls:[{id:`c${i}`,name:'search',arguments:{query:`q${i}`}}]},{role:'tool' as const,toolCallId:`c${i}`,toolName:'search',content:'observed line data\n'.repeat(300)}]).flat()]
  compactPhysically(messages,{limit:Infinity})
  expect(messages.reduce((sum,message)=>sum+estimatedMessageTokens(message),0)).toBeGreaterThanOrEqual(500000)
  const measure=()=>{
    const started=process.cpuUsage(),result=compactPhysically(messages,{limit:150000,target:100000})
    const elapsed=process.cpuUsage(started)
    return {result,cpuMs:(elapsed.user+elapsed.system)/1000}
  }
  // process.cpuUsage считает все потоки процесса (GC, JIT), поэтому берём лучший из трёх замеров: он отражает стоимость алгоритма, а не шум нагрузки.
  measure()
  const runs=[measure(),measure(),measure()]
  const {result}=runs[0],cpuMs=Math.min(...runs.map(run=>run.cpuMs))
  console.info(`[context] event=cpu-benchmark sample=${sample} messages=${messages.length} cpu_ms=${cpuMs} before=${result.before} after=${result.after}`)
  expect(cpuMs).toBeLessThanOrEqual(100)
  expect(result.after).toBeLessThanOrEqual(100000)
  expect(result.fits).toBe(true)
})
