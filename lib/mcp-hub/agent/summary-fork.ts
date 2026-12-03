import type { ChatMessage } from '../protocol'
import type { ProviderPricing } from '../delegate/types'
import { sourceId } from './summary-selection'

export function forkSummaryRequest(prefix:ChatMessage[], instruction:string, sources:ChatMessage[]):ChatMessage[] | null {
  const ids=new Set(prefix.map(sourceId))
  const carry=sources.filter(message=>!ids.has(sourceId(message)))
  if(carry.some(message=>!message.content.startsWith('[PREVIOUS')))return null
  return [...prefix,{role:'user',content:instruction+'\nСуммируй только обработанные источники SCOPE, не включай сохраняемый хвост. Более поздние источники заменяют явно отменённые решения.\nНЕ вызывай инструменты. Ответь только текстом сводки в требуемом формате.\nSCOPE: '+sources.filter(message=>ids.has(sourceId(message))).map(sourceId).join(', ')+(carry.length?'\n'+carry.map(message=>message.content).join('\n\n'):'')}]
}

export function preferCachedSummary(main:ProviderPricing, cheap:ProviderPricing, prefixTokens:number, instructionTokens:number, cheapTokens:number, outputTokens:number, warm:boolean):boolean {
  if(!warm)return false
  const read=main.cacheReadPer1M??main.inputPer1M*(main.cacheReadMultiplier??1)
  return prefixTokens*read+instructionTokens*main.inputPer1M+outputTokens*main.outputPer1M < cheapTokens*cheap.inputPer1M+outputTokens*cheap.outputPer1M
}
