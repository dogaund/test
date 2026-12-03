import {expect,it} from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {captureFileReadsAsync,refreshFileObservations,staleFileReads,normalizeReadRange} from '@/lib/mcp-hub/agent/file-observations'
import {sourceId} from '@/lib/mcp-hub/agent/summary-selection'
import type {ChatMessage} from '@/lib/mcp-hub/delegate/llm-client'
it('normalizes every supported read-range spelling',()=>{
  // Аудит c22 (P2-1): offset — 1-based (схема read_file_range: «1-based line
  // number to start from»), индекс среза = offset-1.
  expect(normalizeReadRange({offset:2,limit:3})).toEqual({start:1,end:4})
  expect(normalizeReadRange({offset:1})).toEqual({start:0,end:undefined})
  expect(normalizeReadRange({line_start:3,line_end:5})).toEqual({start:2,end:5})
  expect(normalizeReadRange({head:4})).toEqual({start:0,end:4})
  expect(normalizeReadRange({tail:2},10)).toEqual({start:8})
  expect(normalizeReadRange({range:[3,7]})).toEqual({start:2,end:7})
})
it('detects shell/external edits through stat without invalidating unrelated ranges',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'stale-v3-')),file=path.join(dir,'a.ts')
  try{
    await fs.writeFile(file,'one\ntwo\nthree')
    const call={id:'r',name:'fs__read_file',arguments:{path:file,offset:0,limit:1}}
    const message=await captureFileReadsAsync({role:'tool',toolCallId:'r',content:'one'},call),messages:ChatMessage[]=[{role:'assistant',content:'',toolCalls:[call]},message]
    await fs.writeFile(file,'one\ntwo\nchanged outside range')
    await refreshFileObservations(messages)
    expect(staleFileReads(messages).has(sourceId(message))).toBe(false)
    await fs.writeFile(file,'changed first line\ntwo\nthree')
    await refreshFileObservations(messages)
    expect(staleFileReads(messages).has(sourceId(message))).toBe(true)
  }finally{await fs.rm(dir,{recursive:true,force:true})}
})
