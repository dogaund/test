import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {expect,it} from 'vitest'
import type {ChatMessage} from '@/lib/mcp-hub/delegate/llm-client'
import {attachWorkingSet,diffLines,focusedExcerpt,materializeWorkingSet} from '@/lib/mcp-hub/agent/working-set'
import {estimateTextTokens} from '@/lib/mcp-hub/agent/token-estimate'

const tmp=()=>fs.mkdtemp(path.join(os.tmpdir(),'ws-'))
const snap=(file:string,extra={}):ChatMessage=>({role:'tool',content:'OLD',economyFileSnapshots:[{path:file,mtime:0,size:0,sha256:'x',...extra}]})
const summary=(old:ChatMessage[]):ChatMessage=>({role:'assistant',content:'summary',economySummary:'s',economyOriginals:old})

it('рабочий набор стоит сразу после сводки и не уезжает в конец при повторном attach',async()=>{
  const root=await tmp(),file=path.join(root,'a.ts');await fs.writeFile(file,'CURRENT\n'.repeat(50))
  const old=snap(file),tail:ChatMessage[]=[{role:'user',content:'t1'},{role:'assistant',content:'t2'},{role:'user',content:'t3'}]
  const once=await attachWorkingSet([summary([old]),...tail],[old],root,10000)
  expect(once.findIndex(m=>m.economyWorkingSet)).toBe(1)
  const twice=await attachWorkingSet(once,[old],root,10000)
  expect(twice.findIndex(m=>m.economyWorkingSet)).toBe(1)
  expect(materializeWorkingSet(twice)).toEqual(twice)
})
it('файл на 50k токенов: выдержка вокруг правки в строках 900–920, начала файла нет',async()=>{
  const root=await tmp(),file=path.join(root,'big.ts')
  await fs.writeFile(file,Array.from({length:2000},(_,i)=>`line ${i+1} `+'x'.repeat(80)).join('\n'))
  const old=snap(file,{start:900,end:920})
  const result=await attachWorkingSet([summary([old]),{role:'user',content:'go'}],[old],root,60000)
  const content=result.find(m=>m.economyWorkingSet)!.content
  expect(content).toContain('line 900 ')
  expect(content).not.toContain('line 1 ')
  expect(content).toContain('[строки ')
})
it('5 файлов при бюджете 25k: ни один не занимает больше 6k токенов',async()=>{
  const root=await tmp(),olds:ChatMessage[]=[]
  for(let i=0;i<5;i++){const file=path.join(root,`f${i}.ts`);await fs.writeFile(file,Array.from({length:3000},(_,n)=>`f${i} row ${n} `+'y'.repeat(60)).join('\n'));olds.push(snap(file))}
  const result=await attachWorkingSet([summary(olds),{role:'user',content:'go'}],olds,root,300000)
  const content=result.find(m=>m.economyWorkingSet)!.content
  const sections=content.split(/\n### /).slice(1)
  expect(sections).toHaveLength(5)
  for(const section of sections)expect(estimateTextTokens(section)).toBeLessThanOrEqual(6000+50)
})
it('файлы из последней ошибки получают приоритет',async()=>{
  const root=await tmp(),a=path.join(root,'old-used.ts'),b=path.join(root,'failing.ts')
  await fs.writeFile(a,'AAA\n'.repeat(10));await fs.writeFile(b,'BBB\n'.repeat(10))
  const history:ChatMessage[]=[snap(b),snap(a),{role:'tool',content:'TypeError in failing.ts',economyError:true}]
  const result=await attachWorkingSet([summary(history),{role:'user',content:'go'}],history,root,3000)
  const content=result.find(m=>m.economyWorkingSet)?.content??''
  expect(content.indexOf('failing.ts')).toBeGreaterThan(-1)
  expect(content.indexOf('failing.ts')).toBeLessThan(content.indexOf('old-used.ts')===-1?Infinity:content.indexOf('old-used.ts'))
})
it('парсер diff и выдержка без диапазонов',()=>{
  expect(diffLines('@@ строка 12 @@\n- a\n+ b\n@@ строка 40 @@\n+ c')).toEqual([12,40])
  const text='z'.repeat(40000)
  expect(focusedExcerpt(text,[],500)).toContain('read file for remainder')
})
