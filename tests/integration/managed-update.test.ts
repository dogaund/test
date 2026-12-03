/** ARCH5 §4.3: полный цикл установки/перезапуска (сборка, процессы) — вне PR-прогона, `pnpm test:integration`. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { writeZip } from '../helpers/update-fixture'

let root: string, proc: ChildProcess | undefined, port: number, output: string
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function status(state: string) {
  const end = Date.now() + 20000
  while (Date.now() < end) {
    const value = await fs.readFile(path.join(root, '.mcp-hub-updater/status.json'), 'utf8').then(text => JSON.parse(text)).catch(() => null)
    if (value?.state === state) return value
    if (proc?.exitCode !== null) throw Error(`launcher exited: ${output}`)
    await pause(100)
  }
  throw Error(`Did not reach ${state}: ${output}`)
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-update-'))
  output = ''
  const server = http.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening')
  port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve()))
  for (const dir of ['scripts', 'app', '.next', '.mcp-hub', '.mcp-hub-updater', 'node_modules/next/dist/bin']) await fs.mkdir(path.join(root, dir), { recursive: true })
  for (const name of ['managed-launch.mjs', 'update-archive.mjs', 'update-transaction.mjs', 'update-lock.mjs']) await fs.copyFile(path.join(process.cwd(), 'scripts', name), path.join(root, 'scripts', name))
  await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  await fs.writeFile(path.join(root, 'app/page.tsx'), 'old app')
  await fs.writeFile(path.join(root, '.next/BUILD_ID'), 'old build')
  await fs.writeFile(path.join(root, '.mcp-hub/chats.json'), 'PRIVATE CURRENT CHATS')
  await fs.writeFile(path.join(root, 'llm-providers.json'), 'PRIVATE CURRENT KEYS')
  await fs.writeFile(path.join(root, 'node_modules/next/dist/bin/next'), `const fs=require('node:fs'),http=require('node:http');const app=fs.readFileSync('app/page.tsx','utf8');if(process.argv[2]==='build'){if(app==='fail-build')process.exit(1);fs.mkdirSync('.next',{recursive:true});fs.writeFileSync('.next/BUILD_ID',app)}else{if(app==='fail-start')process.exit(1);http.createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({version:app}))}).listen(Number(process.argv[process.argv.indexOf('-p')+1]),'127.0.0.1')}`)
})
afterEach(async () => {
  if (proc && proc.exitCode === null) { proc.kill('SIGTERM'); await Promise.race([once(proc, 'exit'), pause(5000)]) }
  await fs.rm(root, { recursive: true, force: true })
})
async function launch() {
  proc = spawn(process.execPath, [path.join(root, 'scripts/managed-launch.mjs')], { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
  proc.stdout?.on('data', chunk => { output += chunk }); proc.stderr?.on('data', chunk => { output += chunk })
  const end = Date.now() + 10000
  while (Date.now() < end) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/config`)).ok) return } catch { /* waiting for child */ }
    await pause(100)
  }
  throw Error(`No running application: ${output}`)
}
async function queue(app: string) {
  const scripts: Record<string, string> = {}
  for (const name of ['managed-launch.mjs', 'update-archive.mjs', 'update-transaction.mjs', 'update-lock.mjs']) scripts[`scripts/${name}`] = await fs.readFile(path.join(process.cwd(), 'scripts', name), 'utf8')
  await writeZip(path.join(root, '.mcp-hub-updater/upload-test.zip'), { ...scripts, 'app/page.tsx': app })
  await fs.writeFile(path.join(root, '.mcp-hub-updater/pending.json'), JSON.stringify({ file: 'upload-test.zip' }))
}
describe('managed installer end to end with controlled build process', () => {
  it('installs, builds, restarts, and checks the new process', async () => {
    await launch(); await queue('new app'); await status('success')
    expect(await (await fetch(`http://127.0.0.1:${port}/api/config`)).json()).toEqual({ version: 'new app' })
    expect(await fs.readFile(path.join(root, '.mcp-hub/chats.json'), 'utf8')).toBe('PRIVATE CURRENT CHATS')
    expect(await fs.readFile(path.join(root, 'llm-providers.json'), 'utf8')).toBe('PRIVATE CURRENT KEYS')
  })
  it.each(['fail-build', 'fail-start'])('automatically rolls back %s and serves the previous build', async failure => {
    await launch(); await queue(failure)
    const result = await status('failed')
    expect(result.detail).toContain('предыдущая версия восстановлена')
    expect(await fs.readFile(path.join(root, 'app/page.tsx'), 'utf8')).toBe('old app')
    expect(await fs.readFile(path.join(root, '.next/BUILD_ID'), 'utf8')).toBe('old build')
    expect(await (await fetch(`http://127.0.0.1:${port}/api/config`)).json()).toEqual({ version: 'old app' })
    expect(await fs.readFile(path.join(root, '.mcp-hub/chats.json'), 'utf8')).toBe('PRIVATE CURRENT CHATS')
  })
})
