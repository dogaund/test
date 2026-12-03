import { createHash } from 'node:crypto'
import { normalizeDependencies, type RequestBlock } from './request-preview'

/** Keys contain no request text or image payloads. Tool order and message indices may change. */
export function identifyRequestBlocks(blocks: RequestBlock[]): RequestBlock[] {
  const occurrences = new Map<string, number>()
  return blocks.map(block => {
    const identity = block.kind === 'tool' ? ['tool', block.title]
      : block.role === 'system' ? ['system', block.kind, block.content]
      : [block.sourceId ?? block.content, block.role, block.kind,
          block.kind === 'protocol' ? block.callIds : block.id.split(':').at(-1)]
    const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    const occurrence = occurrences.get(hash) ?? 0
    occurrences.set(hash, occurrence + 1)
    return {...block, selectionKey: occurrence ? createHash('sha256').update(`${hash}:${occurrence}`).digest('hex') : hash}
  })
}

export function applyRequestExclusions(blocks: RequestBlock[], excluded: string[] = []): RequestBlock[] {
  const keys = new Set(excluded)
  return normalizeDependencies(blocks.map(block => ({...block, enabled: block.enabled && !keys.has(block.selectionKey!)})))
}

/** Preserve choices for temporarily absent tools/history; explicit reset clears those too. */
export function mergeRequestExclusions(previous: string[], blocks: RequestBlock[], reset = false): string[] {
  const keys = new Set(reset ? [] : previous)
  for (const block of normalizeDependencies(blocks)) {
    if (!block.selectionKey) continue
    if (block.enabled) keys.delete(block.selectionKey)
    else keys.add(block.selectionKey)
  }
  if (keys.size > 10000) throw new Error('Слишком много сохранённых исключений. Верните автоматический состав.')
  return [...keys].sort()
}
