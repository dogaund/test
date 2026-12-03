import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { getHubHome } from '../cache-dir'
import type { ChatMessage } from '../protocol'
import { resultKind, resultWindow } from './context-result'
import { sourceId } from './summary-selection'
import { estimateTextTokens } from './token-estimate'

const locks = new Map<string, Promise<unknown>>()
function directory(chatId: string) {
  if (!/^[\w-]+$/.test(chatId)) throw new Error('Некорректный чат')
  return path.join(getHubHome(), 'agent', 'artifacts', chatId)
}
async function serial<T>(chatId: string, work: () => Promise<T>): Promise<T> {
  const operation = (locks.get(chatId) ?? Promise.resolve()).catch(() => {}).then(work)
  locks.set(chatId, operation)
  try { return await operation } finally { if (locks.get(chatId) === operation) locks.delete(chatId) }
}
export interface ContextStorage {
  save(text: string): Promise<string>
  read(id: string): Promise<string | null>
}
export function contextStorage(scope: string, quota?: number): ContextStorage {
  return { save: text => saveArtifact(scope, text, quota), read: id => readSavedArtifact(scope, id) }
}
export async function saveArtifact(chatId: string, text: string, quota = 500 * 1024 ** 2): Promise<string> {
  const dir = directory(chatId), bytes = Buffer.byteLength(text)
  if (!Number.isFinite(quota) || quota < 0 || bytes > quota) throw new Error('Результат превышает квоту артефактов чата; оригинал не сохранён')
  const id = `art_${createHash('sha256').update(text).digest('hex')}`
  return serial(chatId, async () => {
    await fs.mkdir(dir, { recursive: true })
    const target = path.join(dir, `${id}.txt`), temporary = `${target}.${randomUUID()}.tmp`
    try { await fs.access(target); await fs.utimes(target, new Date(), new Date()) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try { await fs.writeFile(temporary, text, { mode: 0o600 }); await fs.rename(temporary, target) }
      finally { await fs.rm(temporary, { force: true }) }
    }
    await fs.rm(path.join(dir, `${id}.deleted`), { force: true })
    const entries = await Promise.all((await fs.readdir(dir)).filter(name => /^art_[a-f0-9]{64}\.txt$/.test(name)).map(async name => ({ name, stat: await fs.stat(path.join(dir, name)) })))
    let total = entries.reduce((sum, entry) => sum + entry.stat.size, 0)
    for (const entry of entries.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs)) {
      if (total <= quota) break
      if (entry.name === `${id}.txt`) continue
      await fs.writeFile(path.join(dir, entry.name.replace(/\.txt$/, '.deleted')), 'Артефакт удалён: вытеснен по квоте LRU.', { mode: 0o600 })
      await fs.rm(path.join(dir, entry.name), { force: true })
      total -= entry.stat.size
    }
    return id
  })
}
export async function readSavedArtifact(chatId: string, id: string): Promise<string | null> {
  if (!/^art_[a-f0-9]{64}$/.test(id)) return null
  return serial(chatId, async () => {
    const target = path.join(directory(chatId), `${id}.txt`)
    try { const text = await fs.readFile(target, 'utf8'); await fs.utimes(target, new Date(), new Date()); return text }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
  })
}
export async function artifactStatus(chatId: string, id: string): Promise<'available' | 'evicted' | 'missing'> {
  if (!/^art_[a-f0-9]{64}$/.test(id)) return 'missing'
  return serial(chatId, async () => {
    const dir = directory(chatId)
    try { await fs.access(path.join(dir, `${id}.txt`)); return 'available' }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    try { await fs.access(path.join(dir, `${id}.deleted`)); return 'evicted' }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return 'missing' }
  })
}
export async function deleteArtifacts(chatId: string): Promise<void> {
  await serial(chatId, () => fs.rm(directory(chatId), { recursive: true, force: true }))
}
export async function retrofitArtifacts(chatId: string, messages: ChatMessage[], cap: number, maxBytes: number, quota?: number, count = estimateTextTokens): Promise<ChatMessage[]> {
  const result = messages.slice()
  for (let index = 0; index < result.length; index++) {
    const message = result[index]
    if (message.role !== 'tool' || message.economyArtifactId || message.economyServerCompacted || message.economyOpaque || count(message.content) <= cap && Buffer.byteLength(message.content) <= maxBytes) continue
    const id = await saveArtifact(chatId, message.content, quota)
    let budget = cap, content = resultWindow(message.content, budget, id, resultKind(message.toolName ?? '', message.content), count).text
    while (Buffer.byteLength(content) > maxBytes && budget > 1) {
      budget = Math.max(1, Math.floor(budget * .75))
      content = resultWindow(message.content, budget, id, resultKind(message.toolName ?? '', message.content), count).text
    }
    if (Buffer.byteLength(content) > maxBytes) throw new Error('Служебный маркер результата превышает байтовый лимит запроса')
    result[index] = { ...message, content, economySource: sourceId(message), economyArtifactId: id }
  }
  return result
}
