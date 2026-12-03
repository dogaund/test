import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTransaction, applyTransaction, rollbackTransaction } from '../scripts/update-transaction.mjs'

let root: string, stage: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'update-transaction-'))
  stage = path.join(root, '.mcp-hub-updater/stage')
  for (const dir of ['app', '.next', '.mcp-hub', '.mcp-hub-cache', '.mcp-hub-updater/stage/app']) await fs.mkdir(path.join(root, dir), { recursive: true })
  for (const [name, data] of Object.entries({ 'app/page.tsx': 'old app', '.next/BUILD_ID': 'old build', '.mcp-hub/chats.json': 'current chats', '.mcp-hub-cache/model': 'current cache', 'llm-providers.json': 'current keys', 'mcp-servers.json': 'current servers', '.env.local': 'current environment' })) await fs.writeFile(path.join(root, name), data)
  await fs.writeFile(path.join(stage, 'app/page.tsx'), 'new app')
})
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })
async function checkData() {
  for (const [name, data] of Object.entries({ '.mcp-hub/chats.json': 'current chats', '.mcp-hub-cache/model': 'current cache', 'llm-providers.json': 'current keys', 'mcp-servers.json': 'current servers', '.env.local': 'current environment' })) expect(await fs.readFile(path.join(root, name), 'utf8')).toBe(data)
}
describe('transactional update', () => {
  it('replaces code, backs up the build, and never overwrites private data', async () => {
    const { journal, incoming } = await createTransaction(root, [{ name: 'app/page.tsx' }], 'next')
    await applyTransaction(root, stage, journal, incoming)
    expect(await fs.readFile(path.join(root, 'app/page.tsx'), 'utf8')).toBe('new app')
    expect(await fs.readFile(path.join(journal.backup, '.next/BUILD_ID'), 'utf8')).toBe('old build')
    await checkData()
  })
  it('restores source and compiled build after a failed build', async () => {
    const { journal, incoming } = await createTransaction(root, [{ name: 'app/page.tsx' }], 'next')
    await applyTransaction(root, stage, journal, incoming)
    await fs.mkdir(path.join(root, '.next')); await fs.writeFile(path.join(root, '.next/BUILD_ID'), 'broken build')
    await rollbackTransaction(root, journal)
    expect(await fs.readFile(path.join(root, 'app/page.tsx'), 'utf8')).toBe('old app')
    expect(await fs.readFile(path.join(root, '.next/BUILD_ID'), 'utf8')).toBe('old build')
    await checkData()
  })
  it('recovers a partially applied journal after interruption', async () => {
    const { journal } = await createTransaction(root, [{ name: 'app/page.tsx' }], 'next')
    await fs.rename(path.join(root, 'app'), path.join(journal.backup, 'app'))
    await rollbackTransaction(root, JSON.parse(await fs.readFile(path.join(root, '.mcp-hub-updater/transaction.json'), 'utf8')))
    expect(await fs.readFile(path.join(root, 'app/page.tsx'), 'utf8')).toBe('old app')
    expect(await fs.readFile(path.join(root, '.next/BUILD_ID'), 'utf8')).toBe('old build')
    await checkData()
  })
  it('rejects a corrupted journal that targets personal data', async () => {
    const { journal } = await createTransaction(root, [{ name: 'app/page.tsx' }], 'next')
    await expect(rollbackTransaction(root, { ...journal, targets: ['.mcp-hub'] })).rejects.toThrow('Повреждённый журнал')
    await checkData()
  })
  it('removes newly added code during rollback', async () => {
    await fs.mkdir(path.join(stage, 'hooks')); await fs.writeFile(path.join(stage, 'hooks/new.ts'), 'new hook')
    const { journal, incoming } = await createTransaction(root, [{ name: 'app/page.tsx' }, { name: 'hooks/new.ts' }], 'next')
    await applyTransaction(root, stage, journal, incoming); await rollbackTransaction(root, journal)
    await expect(fs.access(path.join(root, 'hooks'))).rejects.toThrow()
    await checkData()
  })
})
