import type { ChatMessage, ToolDef } from '../protocol'
import {inspectRequestImage} from './request-image'
import { estimateTextTokens } from './token-estimate'
import { DELEGATION_PROMPT, isDelegationTool } from './delegation-context'

export interface RequestBlock {
  /** Server-issued stable identity; never use transient message/tool indices for saved choices. */
  selectionKey?: string
  sourceId?: string
  summaryId?: string
  pinned?: boolean
  id: string
  title: string
  kind: 'text' | 'image' | 'tool' | 'protocol'
  group: string
  content: string
  enabled: boolean
  automatic?: boolean
  message?: number
  current?: boolean
  mime?: string
  tool?: number
  schema?: Record<string, unknown>
  role?: string
  readonly?: boolean
  callIds?: string[]
  attachmentName?: string
  originalName?: string
  originalBytes?: number
  attachmentBytes?: number
  origin?: string
  truncatedNote?: string
  dimensions?: { w: number; h: number }
  imageTokens?: number
}
export interface RequestEdit { id: string; enabled: boolean; content: string; automatic?: boolean }
export interface RequestSelection { revision: string; edits: RequestEdit[]; maxOutputTokens?: number; reviewEachStep?: boolean }

export type RequestTextPart = {content: string; attachmentName?: string}
export function requestBlocks(messages: ChatMessage[], tools: ToolDef[], currentMessage = messages.length - 1, textParts?: Map<number,RequestTextPart[]>): RequestBlock[] {
  const blocks: RequestBlock[] = []
  messages.forEach((m, i) => {
    const structured = textParts?.get(i)
    const parts = structured?.map(p=>p.content) ?? (m.role === 'system' ? m.content.split('\n') : m.content.split(/(?=\n\nФайл:)/))
    parts.forEach((content, n) => blocks.push({ id: `m${i}:${n}`, sourceId:m.economySource, summaryId:m.economySummary, pinned:m.economyPinned, message: i, current: i === currentMessage, role: m.role, kind: 'text', automatic: true, attachmentName: structured?.[n]?.attachmentName, group: m.economySummary ? 'Сводка истории' : m.role === 'system' ? 'Инструкции' : (structured ? structured[n]?.attachmentName : content.trimStart().startsWith('Файл:')) ? 'Файлы' : i === currentMessage ? 'Сообщение' : 'История', title: content.trim().split('\n')[0]?.slice(0, 100) || m.role, content, enabled: true,
      ...(m.role === 'system' && content === DELEGATION_PROMPT ? {group:'Делегирование'} : {}),
      ...(m.role === 'tool' ? {callIds: [m.toolCallId ?? '']} : {}) }))
    if (m.toolCalls?.length) blocks.push({ id: `p${i}`, sourceId:m.economySource, pinned:m.economyPinned, message: i, kind: 'protocol', group: 'Вызовы инструментов', title: m.toolCalls.map(c => c.name).join(', '), content: JSON.stringify(m.toolCalls, null, 2), role: m.role, readonly: true, enabled: true, callIds: m.toolCalls.map(c => c.id) })
    m.images?.forEach((img, n) => blocks.push({ id: `i${i}:${n}`, sourceId:m.economySource, message: i, current: i === currentMessage, role: m.role, kind: 'image', group: 'Изображения', title: `Изображение ${n + 1}`, content: img.data, mime: img.mimeType, enabled: true,
      ...(m.role === 'tool' ? {callIds: [m.toolCallId ?? '']} : {}) }))
  })
  tools.forEach((t, i) => blocks.push({ id: `t${i}`, tool: i, kind: 'tool', group: isDelegationTool(t.name) ? 'Делегирование' : 'Инструменты', title: t.name, content: t.description ?? '', schema: t.inputSchema, enabled: true }))
  return blocks
}
export function blockTokens(b: RequestBlock): number {
  if (!b.enabled) return 0
  if (b.kind === 'image') return b.imageTokens ?? 1600
  return estimateTextTokens(b.content) + (b.kind === 'tool' ? estimateTextTokens(JSON.stringify({name:b.title,parameters:b.schema})) : 4)
}
export function selectionError(blocks: RequestBlock[], requireTask = true): string {
  if (requireTask && !blocks.some(b => b.enabled && b.current && (b.kind === 'image' || b.kind === 'text' && b.content.trim()))) return 'Включите текущее сообщение или вложение.'
  if (blocks.some(b => b.enabled && b.kind === 'image' && (!b.content.length || b.content.length > 20 * 1024 ** 2 || b.content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b.content)))) return 'Некорректный base64 изображения.'
  return ''
}
/** A disabled protocol half removes its whole call/result batch, including images. */
export function normalizeDependencies(blocks: RequestBlock[]): RequestBlock[] {
  const disabled = new Set(blocks.filter(b => !b.enabled).flatMap(b => b.callIds ?? []))
  let changed = true
  while (changed) {
    changed = false
    for (const b of blocks) if (b.callIds?.some(id => disabled.has(id))) for (const id of b.callIds) if (!disabled.has(id)) { disabled.add(id); changed = true }
  }
  return blocks.map(b => b.callIds?.some(id => disabled.has(id)) ? {...b, enabled: false} : b)
}
export function selectRequestBlocks(blocks: RequestBlock[], edits: RequestEdit[]): RequestBlock[] {
  if (!Array.isArray(edits) || edits.length > blocks.length) throw new Error('Некорректные блоки запроса')
  const known = new Map(blocks.map(b => [b.id, b]))
  const overrides = new Map<string, RequestEdit>()
  let length = 0
  for (const e of edits) {
    if (!e || typeof e.id !== 'string' || !known.has(e.id) || overrides.has(e.id) || typeof e.content !== 'string' || (length += e.content.length) > 64 * 1024 ** 2 || typeof e.enabled !== 'boolean') throw new Error('Некорректные блоки запроса')
    if (known.get(e.id)?.readonly && e.content !== known.get(e.id)?.content) throw new Error('Поля протокола доступны только для чтения')
    overrides.set(e.id, { id: e.id, content: e.content, enabled: e.enabled, automatic: e.automatic ?? (e.content === known.get(e.id)!.content) })
  }
  return normalizeDependencies(blocks.map(b => {
    const next = {...b, ...overrides.get(b.id)}
    if (b.kind === 'image' && next.content !== b.content) {
      const info = inspectRequestImage(next.content)
      if (info) {next.mime = info.mime; next.dimensions = {w:info.w,h:info.h}; next.imageTokens = info.tokens}
    }
    return next
  }))
}
export function applyRequestEdits(messages: ChatMessage[], tools: ToolDef[], blocks: RequestBlock[], edits: RequestEdit[]) {
  const selected = selectRequestBlocks(blocks, edits)
  const result = messages.map((m, i) => {
    const own = selected.filter(b => b.message === i && b.enabled)
    const changed = selected.some(b=>b.message===i && (!b.enabled || b.automatic===false || b.content!==blocks.find(original=>original.id===b.id)?.content))
    return { ...m, economyManual: m.economyManual || changed, economyPinned: m.economyPinned || changed, economyOriginals:changed?undefined:m.economyOriginals, economySource:m.economySource, content: own.filter(b => b.kind === 'text').map(b => b.content).join(m.role === 'system' ? '\n' : ''), images: own.filter(b => b.kind === 'image').map(b => ({ mimeType: b.mime!, data: b.content })),
      toolCalls: m.toolCalls?.length && !own.some(b => b.kind === 'protocol') ? undefined : m.toolCalls }
  }).filter(m => m.content || m.images?.length || m.toolCalls?.length)
  return { messages: result, tools: selected.filter(b => b.kind === 'tool' && b.enabled).map(b => ({ ...tools[b.tool!], description: b.content })) }
}

export interface RequestReview {
  id: string
  model: string
  blocks: RequestBlock[]
  contextTokens: number
  maxOutputTokens: number
  sourceRevision?: string
}

/** Rebase by attachment/tool identity and source text when history indices move. */
export function rebaseRequestBlocks(original: RequestBlock[], edited: RequestBlock[], next: RequestBlock[]): RequestBlock[] {
  const used = new Set<string>()
  return next.map(block => {
    const candidates = original.filter(b=>!used.has(b.id)&&b.kind===block.kind&&b.group===block.group)
    const before = (block.selectionKey ? original.find(b=>!used.has(b.id)&&b.selectionKey===block.selectionKey) : undefined) ?? (block.attachmentName ? candidates.find(b=>b.attachmentName===block.attachmentName)
      : block.current ? candidates.find(b=>b.current)
      : block.kind === 'tool' ? candidates.find(b=>b.title===block.title)
      : candidates.find(b=>b.content===block.content) ?? candidates.find(b=>b.id===block.id&&b.title===block.title))
    if (!before) return block
    used.add(before.id)
    const edit = edited.find(b=>b.id===before.id)
    if (!edit) return block
    return {...block, enabled:edit.enabled, automatic:edit.automatic, content:block.readonly || block.current&&block.group==='Сообщение' ? block.content : edit.content!==before.content?edit.content:block.content}
  })
}

/** Re-enabling a protocol block also re-enables the call/result batch. */
export function reconcileRequestBlocks(previous: RequestBlock[], next: RequestBlock[]): RequestBlock[] {
  const enabling = new Set(next.filter(b=>b.enabled && previous.find(p=>p.id===b.id)?.enabled===false).flatMap(b=>b.callIds ?? []))
  let changed = true
  while(changed) {
    changed = false
    for(const b of next) if(b.callIds?.some(id=>enabling.has(id))) for(const id of b.callIds) if(!enabling.has(id)) {enabling.add(id);changed=true}
  }
  return normalizeDependencies(next.map(b=>b.callIds?.some(id=>enabling.has(id)) ? {...b,enabled:true} : b))
}
