/**
 * ИНТЕГРАЦИОННЫЙ профиль (аудит тестов ARCH4 §4): изменение roots БЕЗ
 * рестарта на РЕАЛЬНОМ @modelcontextprotocol/server-filesystem
 * ЗАКРЕПЛЁННОЙ версии (devDependency, без непинованного npx -y).
 * Запуск: pnpm test:integration (профиль «Интеграция / nightly»).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

describe('1.2 roots/list_changed: живой server-filesystem (закреплённая версия)', () => {
  it('реальный server-filesystem: папка создана после старта, write_file проходит без перезапуска', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'roots-it-'))
    const first = path.join(base, 'first')
    const later = path.join(base, 'later')
    fs.mkdirSync(first)
    let roots = [first]
    const client = new Client({ name: 'mcp-hub', version: '1.0.0' }, { capabilities: { roots: { listChanged: true } } })
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: roots.map((dir) => ({ uri: pathToFileURL(dir).href, name: path.basename(dir) })),
    }))
    // Закреплённая dev-зависимость: файл пакета напрямую, БЕЗ npx -y.
    const pinnedEntry = path.resolve('node_modules/@modelcontextprotocol/server-filesystem/dist/index.js')
    const transport = new StdioClientTransport({ command: process.execPath, args: [pinnedEntry, first] })
    try {
      await client.connect(transport)
      fs.mkdirSync(later)
      const target = path.join(later, 'a.txt')
      const before = await client.callTool({ name: 'write_file', arguments: { path: target, content: 'x' } })
      expect(before.isError).toBe(true)

      roots = [first, later]
      await client.sendRootsListChanged()
      let ok = false
      for (let i = 0; i < 60 && !ok; i++) {
        await new Promise((r) => setTimeout(r, 100))
        const res = await client.callTool({ name: 'write_file', arguments: { path: target, content: 'hello' } })
        ok = !res.isError
      }
      expect(ok).toBe(true)
      expect(fs.readFileSync(target, 'utf8')).toBe('hello')
    } finally {
      await client.close().catch(() => {})
      fs.rmSync(base, { recursive: true, force: true })
    }
  }, 120000)
})
