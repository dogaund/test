import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { releaseFiles } from './helpers/update-fixture'
const exec = promisify(execFile)
let temp: string, source: string, target: string
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'offline-update-'))
  source = path.join(temp, 'release'); target = path.join(temp, 'installed')
  for (const dir of [source, path.join(target, 'app'), path.join(target, '.next'), path.join(target, '.mcp-hub'), path.join(target, 'node_modules/next/dist/bin')]) await fs.mkdir(dir, { recursive: true })
  const files: Record<string, string> = releaseFiles()
  for (const name of ['install-update.mjs', 'update-archive.mjs', 'update-transaction.mjs', 'update-lock.mjs']) files[`scripts/${name}`] = await fs.readFile(path.join(process.cwd(), 'scripts', name), 'utf8')
  for (const [name, content] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true }); await fs.writeFile(path.join(source, name), content) }
  await fs.writeFile(path.join(source, 'release-files.json'), JSON.stringify({ format: 'mcp-hub-release-files-v1', files: Object.entries(files).map(([name, data]) => ({ path: name, sha256: createHash('sha256').update(data).digest('hex') })) }))
  await fs.writeFile(path.join(target, 'pnpm-lock.yaml'), files['pnpm-lock.yaml'])
  await fs.writeFile(path.join(target, 'app/page.tsx'), 'old app')
  await fs.writeFile(path.join(target, '.next/BUILD_ID'), 'old build')
  await fs.writeFile(path.join(target, '.mcp-hub/chats.json'), 'latest chats')
  await fs.writeFile(path.join(target, 'node_modules/next/dist/bin/next'), "const fs=require('node:fs');if(process.env.TEST_FAIL_BUILD==='1')process.exit(1);fs.mkdirSync('.next',{recursive:true});fs.writeFileSync('.next/BUILD_ID','new build')")
})
afterEach(async () => { await fs.rm(temp, { recursive: true, force: true }) })
const install = (extra: Record<string, string> = {}) => exec(process.execPath, [path.join(source, 'scripts/install-update.mjs'), target], { env: { ...process.env, PORT: '65534', ...extra } })
describe('offline installer', () => {
  it('verifies release hashes, installs, and preserves the latest chats', async () => {
    const { stdout } = await install()
    expect(stdout).toContain('установлено')
    expect(await fs.readFile(path.join(target, 'app/page.tsx'), 'utf8')).toBe('new application')
    expect(await fs.readFile(path.join(target, '.mcp-hub/chats.json'), 'utf8')).toBe('latest chats')
  })
  it('rolls back source and build on a failed compilation', async () => {
    await expect(install({ TEST_FAIL_BUILD: '1' })).rejects.toThrow()
    expect(await fs.readFile(path.join(target, 'app/page.tsx'), 'utf8')).toBe('old app')
    expect(await fs.readFile(path.join(target, '.next/BUILD_ID'), 'utf8')).toBe('old build')
    expect(await fs.readFile(path.join(target, '.mcp-hub/chats.json'), 'utf8')).toBe('latest chats')
  })
  it('rejects tampered sources before replacing anything', async () => {
    await fs.writeFile(path.join(source, 'app/page.tsx'), 'tampered')
    await expect(install()).rejects.toThrow()
    expect(await fs.readFile(path.join(target, 'app/page.tsx'), 'utf8')).toBe('old app')
    expect(await fs.readFile(path.join(target, '.next/BUILD_ID'), 'utf8')).toBe('old build')
  })
})
