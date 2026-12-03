import { afterEach, beforeEach, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { acquireProcessLock } from '../scripts/update-lock.mjs'
let root: string
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'update-lock-')) })
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })
it('rejects a second installer while the owner is alive', async () => {
  const file = path.join(root, 'owner.json'), release = await acquireProcessLock(file)
  await expect(acquireProcessLock(file)).rejects.toThrow('уже работает')
  await release()
  const next = await acquireProcessLock(file); await next()
})
it('recovers a stale lock left by a terminated installer', async () => {
  const file = path.join(root, 'owner.json')
  await fs.writeFile(file, JSON.stringify({ pid: 2147483647, token: 'old' }))
  const release = await acquireProcessLock(file)
  expect(JSON.parse(await fs.readFile(file, 'utf8')).pid).toBe(process.pid)
  await release()
})
