/**
 * ДЕТЕРМИНИРОВАННАЯ часть roots/list_changed (аудит тестов ARCH4 §4):
 * уведомления менеджера на фиктивных серверах — без реального MCP-процесса
 * (он живёт в tests/integration/roots-list-changed.integration.test.ts,
 * профиль «Интеграция / nightly»).
 *
 * ARCH7 7.5: сеттера-зеркала setAllowedDirectories нет — список пишется в
 * настройки (writeAllowedDirectories), хаб читает его из снимка, а реакция
 * applySettingsChange(["allowedDirectories"]) рассылает roots/list_changed.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { McpHubManager } from '@/lib/mcp-hub/hub'
import { writeAllowedDirectories } from '@/lib/mcp-hub/config'

const fakeServer = (name: string, status: string, sent: string[], hasClient = true) => ({
  state: { name, status },
  client: hasClient ? { sendRootsListChanged: async () => { sent.push(name) } } : null,
})

describe('1.2 roots/list_changed', () => {
  it('notifyRootsChanged шлёт sendRootsListChanged только подключённым клиентам', async () => {
    const sent: string[] = []
    const manager = new McpHubManager()
    const servers: Map<string, unknown> = Reflect.get(manager, 'servers')
    servers.set('a', fakeServer('a', 'connected', sent))
    servers.set('b', fakeServer('b', 'error', sent))
    servers.set('c', fakeServer('c', 'connected', sent, false))
    manager.notifyRootsChanged()
    await Promise.resolve()
    expect(sent).toEqual(['a'])
    await manager.dispose()
  })

  it('запись каталогов + реакция уведомляет серверы, значение — из снимка настроек', async () => {
    const sent: string[] = []
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roots-'))
    const manager = new McpHubManager()
    const servers: Map<string, unknown> = Reflect.get(manager, 'servers')
    servers.set('a', fakeServer('a', 'connected', sent))
    const before = manager.settings()
    writeAllowedDirectories([dir])
    await manager.applySettingsChange(['allowedDirectories'], before)
    await Promise.resolve()
    expect(sent).toEqual(['a'])
    expect(manager.settings().allowedDirectories).toEqual([dir])
    // Зеркала нет: хаб не хранит копию списка каталогов.
    expect(Reflect.has(manager, 'allowedDirectories')).toBe(false)
    expect(Reflect.get(manager, 'setAllowedDirectories')).toBeUndefined()
    await manager.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
