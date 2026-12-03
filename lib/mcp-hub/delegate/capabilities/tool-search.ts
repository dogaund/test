import type { CompleteOptions } from '../llm-client'
import type { LLMProvider } from '../types'
import { nativeClaude, openAIModelVersion } from './model-policy'
import { TASK_TOOL_PREFIX, NOTES_TOOL_PREFIX } from '../../agent/context-policy'
import { estimateTextTokens } from '../../agent/token-estimate'
import { isRecallToolName } from '../../defaults/core-tools'

function alwaysLoadedTool(name: string): boolean {
  return isRecallToolName(name) || name === 'ask_user' || name.startsWith(TASK_TOOL_PREFIX) || name.startsWith(NOTES_TOOL_PREFIX)
}
export function applyToolSearch(body: Record<string, unknown>, provider: LLMProvider, opts: CompleteOptions): void {
  if (!Array.isArray(body.tools) || !body.tools.length) return
  // ТЗ-4 (аудит c6, N-05): гибридный lazy-tools хаба уже сжал выдачу до
  // горячего ядра + search_tools/call_tool. Второй слой провайдерского
  // tool_search поверх него прячет за серверный поиск даже базовые
  // fs__read_text_file / apply_patch / run_command и сами мета-инструменты —
  // двойная косвенность (server tool_search → search_tools → call_tool)
  // стоит 1–2 лишних RTT на каждом цикле. Хаб уже отдал компактные схемы,
  // провайдерское откладывание здесь не нужно.
  if ((opts.tools ?? []).some(tool => tool.name === 'search_tools')) return
  const claude = nativeClaude(provider) && /^claude-(?:(?:fable|mythos)-5|(?:opus|sonnet|haiku)-(?:5|4[.-][5-8]))(?:$|[.-]|-)/i.test(provider.model)
  const version = openAIModelVersion(provider.model)
  const openai = provider.accountAuth !== 'chatgpt' && new URL(provider.baseUrl).hostname === 'api.openai.com' && Array.isArray(body.input) && !!version && (version.major > 5 || version.major === 5 && version.minor >= 4)
  if (!claude && !openai) return
  const tools = opts.tools ?? []
  const servers = new Set(tools.filter(tool => !alwaysLoadedTool(tool.name)).flatMap(tool => tool.serverId ? [tool.serverId] : tool.name.includes('__') ? [tool.name.split('__')[0]] : []))
  const window = provider.models.find(model => model.id === provider.model)?.contextTokens ?? provider.capabilities.maxContextTokens
  const tokens = estimateTextTokens(JSON.stringify(body.tools))
  if (!(window > 0 && tokens > .1 * window) && servers.size <= 5) return
  let deferred = false
  body.tools = body.tools.map(tool => {
    if (alwaysLoadedTool(String(tool.name))) return tool
    deferred = true
    return { ...tool, defer_loading: true }
  })
  if (deferred) (body.tools as unknown[]).push(claude ? { type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex' } : { type: 'tool_search' })
}

export function hasToolSearchContent(content: Array<Record<string, unknown>>): boolean {
  return content.some(block => block.type === 'tool_search_tool_result' || block.type === 'server_tool_use' && String(block.name).startsWith('tool_search_tool_'))
}
export class ToolSearchStreamCapture {
  private blocks = new Map<number, Record<string, unknown>>()
  private arguments = new Map<number, string>()
  start(index: number, block: Record<string, unknown> | null | undefined): void {
    if (block) this.blocks.set(index, structuredClone(block))
  }
  delta(index: number, delta: Record<string, unknown> | null | undefined): void {
    const block = this.blocks.get(index)
    if (!block || !delta) return
    if (delta.type === 'text_delta' && typeof delta.text === 'string') block.text = String(block.text ?? '') + delta.text
    if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') block.thinking = String(block.thinking ?? '') + delta.thinking
    if (delta.type === 'signature_delta' && typeof delta.signature === 'string') block.signature = String(block.signature ?? '') + delta.signature
    if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') this.arguments.set(index, (this.arguments.get(index) ?? '') + delta.partial_json)
  }
  content(): Array<Record<string, unknown>> | undefined {
    const blocks = [...this.blocks.entries()].sort(([a], [b]) => a - b)
    if (!hasToolSearchContent(blocks.map(([, block]) => block))) return
    return blocks.map(([index, block]) => {
      const input = this.arguments.get(index)
      return input ? { ...block, input: JSON.parse(input) } : block
    })
  }
}
