import type { ChatMessage } from '@/lib/mcp-hub/delegate/llm-client'
import {sourceId} from '@/lib/mcp-hub/agent/summary-selection'

export function readSummaryTranscript(value: string | ChatMessage[]): Array<ChatMessage & { id: string }> {
  if(Array.isArray(value)) {
    const last=value.at(-1)?.content??''
    const match=/\nSCOPE: ([^\n]*)/.exec(last)
    if(!match)return readSummaryTranscript(value[1]?.content??'')
    const ids=new Set(match[1].split(', ')),prefix=value.slice(0,-1)
    const sources=prefix.filter(message=>ids.has(sourceId(message))).map(message=>({...message,id:message.messageId??message.economySource??sourceId(message)}))
    const previous=last.indexOf('[PREVIOUS')
    return previous<0?sources:[{role:'user',id:'s1',content:last.slice(previous)},...sources]
  }
  if (value.trim().startsWith('[')) return JSON.parse(value)
  return [...value.matchAll(/^### \[msg:([^\]]+)\] (system|user|assistant|tool)([^\n]*)\n([\s\S]*?)(?=^### \[msg:|$(?![\s\S]))/gm)].map(match => ({id:match[1],role:match[2] as ChatMessage['role'],content:match[4].trim()}))
}
