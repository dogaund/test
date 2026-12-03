import {expect,it} from 'vitest'
import {ContextPolicy,arrivalCap,toArrivalKind} from '@/lib/mcp-hub/agent/context-policy'
import {resultKind,resultWindow} from '@/lib/mcp-hub/agent/context-result'
import {ContextBudget} from '@/lib/mcp-hub/agent/context-budget'
import {estimateTextTokens} from '@/lib/mcp-hub/agent/token-estimate'
import {acceptPhysicalCompaction} from '@/lib/mcp-hub/agent/physical-compaction'
const policy=(mode:'quality'|'economy')=>{
  const b=new ContextBudget({maxContextTokens:200000,maxOutputTokens:16000,vision:'none',toolCalling:'native'})
  return ContextPolicy(b.snapshot(10000),b.capabilities,mode)
}
it('кап зависит от типа результата в quality',()=>{
  const p=policy('quality')
  expect(arrivalCap(p,'command','quality')).toBe(8000)
  expect(arrivalCap(p,'file','quality')).toBe(Math.min(p.C,25000))
  expect(arrivalCap(p,'browser','quality')).toBe(4000)
})
it('economy жёстче, а явная resultTokens приоритетнее',()=>{
  const p=policy('economy')
  expect(arrivalCap(p,'file','economy')).toBeLessThanOrEqual(10000)
  expect(arrivalCap(p,'text','quality',{resultTokens:2000})).toBe(2000)
})
it('команда на 30k токенов режется до ≤8k с маркером recall',()=>{
  const text='line of output\n'.repeat(9000),cap=arrivalCap(policy('quality'),toArrivalKind(resultKind('fs__run_command',text),'fs__run_command'),'quality')
  expect(estimateTextTokens(text)).toBeGreaterThan(cap)
  const shown=resultWindow(text,cap,'art_test','command',estimateTextTokens).text
  expect(estimateTextTokens(shown)).toBeLessThanOrEqual(cap+300)
  expect(shown).toContain('recall:art_test')
})
it('read_file на 20k токенов в quality не режется',()=>{
  const text='const value = 1\n'.repeat(4000)
  expect(estimateTextTokens(text)).toBeLessThan(arrivalCap(policy('quality'),toArrivalKind(resultKind('fs__read_file',text),'fs__read_file'),'quality'))
})
it('T3: stale-reads сама по себе не повод принять сжатие',()=>{
  expect(acceptPhysicalCompaction({paysOff:false,fits:true,prefixRewritten:false,stages:['stale-reads']})).toBe(false)
  expect(acceptPhysicalCompaction({paysOff:false,fits:true,prefixRewritten:true,stages:['stale-reads']})).toBe(true)
  expect(acceptPhysicalCompaction({paysOff:false,fits:false,prefixRewritten:false,stages:[]})).toBe(true)
  expect(acceptPhysicalCompaction({paysOff:true,fits:true,prefixRewritten:false,stages:[]})).toBe(true)
})
