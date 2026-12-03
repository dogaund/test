import { describe, expect, it } from 'vitest'
import { ContextPolicy, compactionPaysOff } from '@/lib/mcp-hub/agent/context-policy'
import { ContextBudget } from '@/lib/mcp-hub/agent/context-budget'
import { resolveTokenEconomy } from '@/lib/mcp-hub/agent/token-economy-settings'
const budget=(W:number)=>new ContextBudget({maxContextTokens:W,maxOutputTokens:4000,vision:'none',toolCalling:'native'})
describe('ContextPolicy revision 3',()=>{
  it.each([32000,128000,200000,400000,1000000])('orders thresholds for W=%d',W=>{
    for(const mode of ['quality','economy'] as const){const b=budget(W),p=ContextPolicy(b.snapshot(1000),{},mode);expect(p.R).toBeLessThan(p.T);expect(p.T).toBeLessThan(p.L);expect(p.C).toBeGreaterThan(0);expect(p.B).toBeLessThanOrEqual(p.T);if(mode==='economy' && p.L-p.S>=50000)expect(p.T).toBeGreaterThanOrEqual(50000)}
  })
  it('migrates old costMode and preserves manual percentages',()=>{
    const p=resolveTokenEconomy({revision:2,costMode:true,triggerPercent:75,targetPercent:40})
    // Правка 3: миграция поднимает ревизию до 4, проценты сохраняются.
    expect(p).toMatchObject({revision:4,thresholdMode:'manual',triggerPercent:75,targetPercent:40})
    expect(resolveTokenEconomy({...p,costMode:false}).targetPercent).toBe(40)
  })
  it('ignores manual percentages in auto mode',()=>{
    const b=budget(200000),snapshot=b.snapshot(1000)
    expect(ContextPolicy(snapshot,{},'economy',{settings:{thresholdMode:'auto',triggerPercent:10}}).T).toBe(ContextPolicy(snapshot,{},'economy').T)
  })
  it('uses manual percentages with physical clamps',()=>{
    const b=budget(200000),p=ContextPolicy(b.snapshot(1000),{},'economy',{settings:{thresholdMode:'manual',triggerPercent:60,targetPercent:30}})
    expect(p.T).toBe(Math.floor(.6*p.L));expect(p.R).toBeGreaterThan(0)
  })
  it('defers small prefix rewrites on a warm cache',()=>{
    const b=budget(200000),p=ContextPolicy(b.snapshot(100000),{},'economy')
    expect(compactionPaysOff(p,100000,97000)).toBe(false)
    expect(compactionPaysOff({...p,coldCache:true},100000,97000)).toBe(true)
  })
  it('does not thrash across 50 fixed-growth iterations',()=>{
    const b=budget(200000),p=ContextPolicy(b.snapshot(1000),{},'economy',{growths:[2000,2000,2000]})
    let estimate=p.R,runs=0
    for(let i=0;i<50;i++){estimate+=2000;if(estimate>=p.T){estimate=p.R;runs++}}
    expect(runs).toBeLessThanOrEqual(Math.ceil(100000/(p.T-p.R))+1)
  })
})
describe('T21 режимы quality и economy',()=>{
  const sonnet={cacheReadPer1M:.3,cacheWritePer1M:3.75,inputPer1M:3,outputPer1M:15}
  const growths=Array(10).fill(3000)
  const snap=(W:number)=>budget(W).snapshot(1000)
  it('economy, L=200k, цены Sonnet → T в 100k–135k, R ≤ .6T',()=>{
    const p=ContextPolicy(snap(200000),{pricing:sonnet},'economy',{growths,fixedTokens:20000})
    expect(p.T).toBeGreaterThanOrEqual(100000);expect(p.T).toBeLessThanOrEqual(135000);expect(p.R).toBeLessThanOrEqual(.6*p.T)
  })
  it('economy, L=1M → T < 200000',()=>{
    expect(ContextPolicy(snap(1000000),{pricing:sonnet},'economy',{growths,fixedTokens:20000}).T).toBeLessThan(200000)
  })
  it('economy без цен → Tmin ≤ T ≤ Q',()=>{
    const p=ContextPolicy(snap(200000),{},'economy',{growths,fixedTokens:20000})
    expect(p.T).toBeLessThanOrEqual(160000);expect(p.T).toBeGreaterThanOrEqual(50000)
  })
  it('quality не изменился: T = min(Q, L−S)',()=>{
    const p=ContextPolicy(snap(200000),{pricing:sonnet},'quality',{growths,fixedTokens:20000})
    expect(p.T).toBe(Math.min(160000,p.L-p.S))
  })
  it('quality: холодный кэш при 100k не сжимает, при 140k сжимает',()=>{
    const stats={growths,fixedTokens:20000,now:Date.now(),lastRequestAt:Date.now()-10*60*1000}
    const low=ContextPolicy(budget(200000).snapshot(100000),{pricing:sonnet},'quality',stats)
    expect(low.shouldCompact).toBe(false)
    const high=ContextPolicy(budget(200000).snapshot(140000),{pricing:sonnet},'quality',stats)
    expect(high.shouldCompact).toBe(true);expect(high.reason).toBe('cold-cache')
  })
})

/* ---------------- ТЗ-3 (B9): калибровка ARRIVAL_DEFAULTS.economy ---------------- */

import { arrivalCap } from '@/lib/mcp-hub/agent/context-policy'

describe('ТЗ-3 (B9): потолок первичного поступления файлов в economy', () => {
  it('на окне L=1 000 000: file=18 000, browser=3 000, command=4 500, C=20 000', () => {
    const p = ContextPolicy(budget(1000000).snapshot(1000), {}, 'economy')
    expect(p.C).toBe(20000)
    expect(arrivalCap(p, 'file', 'economy')).toBe(18000)
    expect(arrivalCap(p, 'browser', 'economy')).toBe(3000)
    expect(arrivalCap(p, 'command', 'economy')).toBe(4500)
    expect(arrivalCap(p, 'text', 'economy')).toBe(8000)
  })
  it('на малом окне L=32 000: C=6 000 и file=6 000 (защита узких моделей сохранена)', () => {
    const p = ContextPolicy(budget(32000).snapshot(1000), {}, 'economy')
    expect(p.C).toBe(6000)
    expect(arrivalCap(p, 'file', 'economy')).toBe(6000)
  })
  it('явная настройка resultTokens пользователя приоритетнее капов', () => {
    const p = ContextPolicy(budget(1000000).snapshot(1000), {}, 'economy')
    expect(arrivalCap(p, 'file', 'economy', { resultTokens: 5000 })).toBe(5000)
  })
})
