import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ToolDef } from '../protocol'
import { directory } from './context-archive'
import { NOTES_TOOL_PREFIX } from './context-policy'

const NOTES_MAX_CHARS = 8000

/** ARCH7 R8+ (в): имена — ленивые геттеры (префикс импортирован из context-policy); порядок полей прежний. */
export const NOTES_TOOL_DEFS: ToolDef[] = [
  {
    get name() { return `${NOTES_TOOL_PREFIX}write` },
    description: 'Долговременные заметки задачи: решения, отвергнутые подходы, договорённости с пользователем. Переживают сжатие контекста. Пиши кратко, обновляй при изменении решений. Итог ≤ 8000 символов.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['content'], properties: { content: { type: 'string' }, mode: { type: 'string', enum: ['replace', 'append'] } } },
  },
  {
    get name() { return `${NOTES_TOOL_PREFIX}read` },
    description: 'Вернуть текущие долговременные заметки задачи.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
]

const notesFile = (chatId: string) => path.join(directory(chatId), 'notes.md')

export function readNotes(chatId: string): string {
  try { return fs.readFileSync(notesFile(chatId), 'utf8') } catch { return '' }
}

function writeNotes(chatId: string, content: string, mode: 'replace' | 'append' = 'replace'): string {
  const next = mode === 'append' && readNotes(chatId) ? `${readNotes(chatId).replace(/\n+$/, '')}\n${content}` : content
  if (next.length > NOTES_MAX_CHARS) throw new Error(`Заметки длиннее ${NOTES_MAX_CHARS} символов (${next.length}): сократи текст или перепиши через mode=replace`)
  const file = notesFile(chatId), tmp = `${file}.${randomUUID()}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, next, 'utf8')
  fs.renameSync(tmp, file)
  return next
}

export function applyNotesTool(chatId: string, name: string, args: Record<string, unknown>): { ok: boolean; text: string } {
  try {
    if (name === `${NOTES_TOOL_PREFIX}read`) return { ok: true, text: readNotes(chatId) || '(заметок нет)' }
    if (typeof args.content !== 'string') return { ok: false, text: 'notes__write: нужен content (строка)' }
    if (args.mode !== undefined && args.mode !== 'replace' && args.mode !== 'append') return { ok: false, text: "notes__write: mode — 'replace' или 'append'" }
    const saved = writeNotes(chatId, args.content, args.mode as 'replace' | 'append' | undefined)
    return { ok: true, text: `Заметки сохранены (${saved.length} символов)` }
  } catch (error) { return { ok: false, text: error instanceof Error ? error.message : String(error) } }
}
