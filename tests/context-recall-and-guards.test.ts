/**
 * [unit] Recall и охрана контекста: шаблоны ошибок, лимиты recall, origin браузера, сканер путей, исключения запроса, symlink-гард, дедуп recall.
 *
 * ARCH5 §4.2: тематический доменный набор вместо однотестовых микро-файлов
 * (каждый исходный файл — свой describe: хелперы и хуки остаются в своей области).
 */
import { expect, it, describe, afterEach } from "vitest"
import { errorLines, resultWindow } from "@/lib/mcp-hub/agent/context-result"
import { recallSource } from "@/lib/mcp-hub/agent/context-recall"
import { sourceId } from "@/lib/mcp-hub/agent/summary-selection"
import { estimateTextTokens } from "@/lib/mcp-hub/agent/token-estimate"
import { type ChatMessage } from "@/lib/mcp-hub/delegate/llm-client"
import { NextRequest } from "next/server"
import { proxy } from "@/proxy"
import { extractPaths } from "@/lib/mcp-hub/agent/core/context-engine-worker"
import { identifyRequestBlocks, applyRequestExclusions, mergeRequestExclusions } from "@/lib/mcp-hub/agent/request-exclusions"
import { requestBlocks } from "@/lib/mcp-hub/agent/request-preview"
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { findDisallowedPath, isPathAllowed } from "@/lib/mcp-hub/path-guard"
import { compactPhysically } from "@/lib/mcp-hub/agent/physical-compaction"

describe("error-patterns", () => {
const reasons=['TypeError: Cannot read properties of undefined','AssertionError: expected 404 to equal 200','✗ should render','npm ERR! code ELIFECYCLE','Segmentation fault (core dumped)','E   ModuleNotFoundError: No module named foo','error TS2322: incompatible type','error[E0308]: mismatched types','panic: runtime error','FAIL package/api','FAILED tests/test_api.py','yarn error command failed','ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL','NullPointerException: api failed','error: could not compile app','Traceback (most recent call last):','Found 3 errors','Tests: 3 failed, 27 passed']
it.each(reasons)('preserves the cause: %s',reason=>{
  const output='log before\n'.repeat(1000)+reason+'\nlog after\n'.repeat(1000)
  expect(errorLines(output).join('\n')).toContain(reason)
  expect(resultWindow(output,1000,'abcdabcd','command').text).toContain(reason)
})
})

describe("recall-limits", () => {
it('uses a quarter of free space by default and half for explicit limits',()=>{
  const message:ChatMessage={role:'tool',content:'some source data\n'.repeat(4000)},id=sourceId(message)
  expect(estimateTextTokens(recallSource([message],{id},undefined,4000))).toBeLessThanOrEqual(1000)
  expect(estimateTextTokens(recallSource([message],{id,limit:100000},undefined,4000))).toBeLessThanOrEqual(2000)
})
it('supports search and line range pages',()=>{
  const message:ChatMessage={role:'tool',content:'one\ntwo error\nthree\nfour error'},id=sourceId(message)
  expect(recallSource([message],{id,pattern:'error'})).not.toContain('\none\n')
  expect(recallSource([message],{id,unit:'lines',offset:1,limit:2})).toContain('two error\n3: three')
})
})

describe("browser-origin", () => {
describe("hub API and opaque browser frames", () => {
  const request = (origin: string, method = "POST") => new NextRequest("http://127.0.0.1:3000/api/config", {
    method, headers: { origin, host: "127.0.0.1:3000" },
  })

  it("blocks sandboxed and external pages from mutating hub settings", () => {
    expect(proxy(request("null")).status).toBe(403)
    expect(proxy(request("https://other.example")).status).toBe(403)
  })

  it("allows same-origin dashboard mutations and read requests", () => {
    expect(proxy(request("http://127.0.0.1:3000")).status).toBe(200)
    expect(proxy(request("null", "GET")).status).toBe(200)
  })
})
})

describe("context-path-scanner", () => {
describe('linear context path scanner', () => {
  it('keeps complete paths and deduplicates in encounter order', () => {
    expect(extractPaths('`src/lib/file.ts` ./tests/file.test.ts /tmp/a.json src/lib/file.ts')).toEqual([
      'src/lib/file.ts', './tests/file.test.ts', '/tmp/a.json',
    ])
  })

  it('supports Windows paths without treating prose as files', () => {
    expect(extractPaths('C:\\work\\src\\file.ts ../src/a.ts extensionless/path plain.txt')).toEqual([
      'C:\\work\\src\\file.ts', '../src/a.ts',
    ])
  })

  it('scans multi-megabyte extensionless output without backtracking', () => {
    const output = 'x'.repeat(2_000_000) + '\n' + 'folder/'.repeat(200_000) + 'noextension\nFAIL src/test.ts'
    expect(extractPaths(output)).toEqual(['src/test.ts'])
  }, 2000)
})
})

describe("request-exclusions", () => {
const read = {name:'read', description:'Read', inputSchema:{type:'object'}}
const write = {name:'write', description:'Write', inputSchema:{type:'object'}}
describe('persistent request exclusions',()=>{
  it('tracks tools by name through pool/model changes and preserves absent tool choices',()=>{
    const original=identifyRequestBlocks(requestBlocks([{role:'user',content:'first task'}],[read,write]))
    const keys=mergeRequestExclusions([],original.map(b=>({...b,enabled:b.title!=='write'})))
    const next=identifyRequestBlocks(requestBlocks([{role:'user',content:'next task'}],[write,read]))
    expect(applyRequestExclusions(next,keys).find(b=>b.title==='write')?.enabled).toBe(false)
    expect(applyRequestExclusions(next,keys).find(b=>b.current)?.enabled).toBe(true)
    const absent=identifyRequestBlocks(requestBlocks([{role:'user',content:'next task'}],[read]))
    expect(mergeRequestExclusions(keys,absent)).toEqual(keys)
    expect(mergeRequestExclusions(keys,absent,true)).toEqual([])
    expect(mergeRequestExclusions(keys,next)).toEqual([])
  })
  it('preserves whole protocol batches rather than leaving an orphaned result',()=>{
    const blocks=identifyRequestBlocks(requestBlocks([{role:'assistant',content:'',toolCalls:[{id:'call',name:'read',arguments:{}}],economySource:'caller'}, {role:'tool',content:'result',toolCallId:'call',economySource:'result'}],[],-1))
    const keys=mergeRequestExclusions([],blocks.map(b=>({...b,enabled:b.kind!=='protocol'})))
    expect(applyRequestExclusions(blocks,keys).filter(b=>b.callIds?.length).every(b=>!b.enabled)).toBe(true)
  })
})
})

describe("path-guard-symlink", () => {
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe("directory guard resolves symlinks", () => {
  it("rejects a symlink inside the root pointing outside, even for a new file", () => {
    const root = mkdtempSync(path.join(tmpdir(), "hub-path-"))
    roots.push(root)
    const allowed = path.join(root, "allowed")
    const outside = path.join(root, "outside")
    mkdirSync(allowed)
    mkdirSync(outside)
    writeFileSync(path.join(outside, "secret.txt"), "secret")
    symlinkSync(outside, path.join(allowed, "link"), process.platform === "win32" ? "junction" : "dir")
    const secret = path.join(allowed, "link", "secret.txt")
    expect(isPathAllowed(secret, [allowed])).toBe(false)
    expect(findDisallowedPath({ path: secret }, [allowed])).toBe(secret)
    expect(isPathAllowed(path.join(allowed, "link", "new.txt"), [allowed])).toBe(false)
    expect(isPathAllowed(path.join(allowed, "good.txt"), [allowed])).toBe(true)
  })
})
})

describe("context-recall-dedup", () => {
const full='original source line\n'.repeat(300)
function history(recalled:string):ChatMessage[]{
  const source:ChatMessage={role:'tool',toolCallId:'read',toolName:'read_file',content:full}
  return [{role:'user',content:'task'},{role:'assistant',content:'',toolCalls:[{id:'read',name:'read_file',arguments:{path:'/source'}}]},source,
    {role:'tool',toolCallId:'recall',toolName:'context__recall',content:recalled,economyRecallOf:sourceId(source)},
    {role:'assistant',content:'Continue'}]
}
it('retains the latest complete recall and removes older full copies below the threshold',()=>{
  const messages=history(full),result=compactPhysically(messages,{limit:100000})
  expect(result.messages.filter(message=>message.content===full)).toHaveLength(1)
  expect(result.messages[3]).toEqual(messages[3])
  expect(result.messages[2].economyOriginals?.[0]).toEqual(messages[2])
})
it('does not replace a complete original with a partial recalled page',()=>{
  const messages=history('original source line'),result=compactPhysically(messages,{limit:100000})
  expect(result.messages[2]).toEqual(messages[2])
  expect(result.messages[3]).toEqual(messages[3])
})
it('does not replace a user-pinned complete original',()=>{
  const messages=history(full)
  messages[2]={...messages[2],economyPinned:true}
  expect(compactPhysically(messages,{limit:100000}).messages[2]).toEqual(messages[2])
})
})
