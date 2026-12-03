import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { inspectArchive, extractManaged } from '../scripts/update-archive.mjs'
import { releaseFiles, writeZip, zipBytes } from './helpers/update-fixture'

let root: string
const lock = Buffer.from('lockfileVersion: 9.0\n')
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'update-archive-')) })
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })

describe('update ZIP validation', () => {
  it.each([false, true])('extracts complete source ZIPs, including empty files (deflate=%s)', async deflate => {
    const file = path.join(root, 'update.zip'), stage = path.join(root, 'stage')
    await writeZip(file, { 'public/empty.txt': '', '.mcp-hub/chats.json': 'DO NOT INSTALL', 'llm-providers.json': 'POOLS' }, deflate)
    const inspected = await inspectArchive(file, lock)
    expect(inspected.release).toBe('fixture-v2')
    await extractManaged(file, inspected, stage)
    expect(await fs.readFile(path.join(stage, 'app/page.tsx'), 'utf8')).toBe('new application')
    expect(await fs.readFile(path.join(stage, 'public/empty.txt'), 'utf8')).toBe('')
    // Пользовательские данные (.mcp-hub: чаты, настройки) обновление не трогает.
    await expect(fs.access(path.join(stage, '.mcp-hub'))).rejects.toThrow()
    // llm-providers.json — управляемый корневой файл (реестр пулов поставляется
    // обновлением; ключи ссылаются на keychain установки), извлекается как код.
    expect(await fs.readFile(path.join(stage, 'llm-providers.json'), 'utf8')).toBe('POOLS')
  })
  it.each(['../escape', '/absolute', 'app/../escape', 'app\\escape', 'app/CON.txt', 'app/file.', 'app//file', 'C:/file'])('rejects unsafe path %s', async name => {
    const file = path.join(root, 'bad.zip')
    await writeZip(file, { [name]: 'unsafe' })
    await expect(inspectArchive(file, lock)).rejects.toThrow()
  })
  it('rejects case collisions on all platforms', async () => {
    const file = path.join(root, 'bad.zip')
    await writeZip(file, { 'app/Page.tsx': 'collision' })
    await expect(inspectArchive(file, lock)).rejects.toThrow('Небезопасная')
  })
  it('rejects a changed dependency lock without extracting', async () => {
    const file = path.join(root, 'bad.zip')
    await writeZip(file, { 'pnpm-lock.yaml': 'different dependencies' })
    await expect(inspectArchive(file, lock)).rejects.toThrow('Изменились зависимости')
  })
  it('rejects incomplete packages and unknown data schemas', async () => {
    const file = path.join(root, 'bad.zip'), files = releaseFiles()
    delete (files as Record<string, string>)['app/page.tsx']
    await fs.writeFile(file, zipBytes(files))
    await expect(inspectArchive(file, lock)).rejects.toThrow('неполный')
    await writeZip(file, { 'update-manifest.json': JSON.stringify({ format: 'mcp-hub-full-update', version: 1, dataSchema: 99, release: 'bad' }) })
    await expect(inspectArchive(file, lock)).rejects.toThrow('схема')
  })
  it('detects corrupted source bytes through CRC before installation', async () => {
    const file = path.join(root, 'bad.zip'), bytes = zipBytes(releaseFiles())
    const index = bytes.indexOf(Buffer.from('new application'))
    bytes[index] ^= 1
    await fs.writeFile(file, bytes)
    const inspected = await inspectArchive(file, lock)
    await expect(extractManaged(file, inspected, path.join(root, 'stage'))).rejects.toThrow('CRC')
  })
})
