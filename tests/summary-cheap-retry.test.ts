import {expect,it} from 'vitest'
import type {ChatMessage,WorkerCompletion} from '@/lib/mcp-hub/delegate/llm-client'
import {generateHistorySummary,summaryRequest} from '@/lib/mcp-hub/history-summary'
import {estimateTextTokens} from '@/lib/mcp-hub/agent/token-estimate'

const done=(text:string,finishReason='end_turn'):{completion:WorkerCompletion}=>({completion:{text,toolCalls:[],usage:{inputTokens:10,outputTokens:10},finishReason,timing:{ttftMs:null,genMs:null}}})
const body=(size:number)=>`<summary>\n1. Исходный запрос и намерение пользователя\n${'цель '.repeat(size)}\n7. Текущая работа\nработа\n8. Следующий шаг\nдалее\n</summary>`
const history:ChatMessage[]=[{role:'user',content:'история '.repeat(6000)},{role:'assistant',content:'работа '.repeat(6000)}]
const run=(replies:Array<{completion:WorkerCompletion}>,extra={})=>{
  const inputs:ChatMessage[][]=[],queue=[...replies]
  const promise=generateHistorySummary({messages:history,contextTokens:200000,summaryTarget:600,signal:new AbortController().signal,generate:async input=>{inputs.push(input);return queue.shift()!},...extra})
  return {inputs,promise}
}
const size=(input:ChatMessage[])=>input.reduce((sum,message)=>sum+estimateTextTokens(message.content),0)

it('слишком длинная сводка → повтор по её тексту, вход < 20% от первого',async()=>{
  const {inputs,promise}=run([done(body(2000)),done(body(40))])
  await promise
  expect(inputs).toHaveLength(2)
  expect(size(inputs[1])).toBeLessThan(size(inputs[0])*.2)
  expect(inputs[1][0].content).toContain('<previous_summary>')
  expect(inputs[1][0].content).toContain('Допустимые идентификаторы источников')
})
it('truncated → следующий запрос снова полный',async()=>{
  const {inputs,promise}=run([done('<summary>обрыв','length'),done(body(40))])
  await promise
  expect(inputs[1][0].content).not.toContain('<previous_summary>')
  expect(size(inputs[1])).toBeGreaterThan(size(summaryRequest(history))*.8)
})
it('два too_long подряд при structuralFallbackAfterTooLong → fallback без третьего запроса',async()=>{
  const {inputs,promise}=run([done(body(2000)),done(body(2000)),done(body(40))],{structuralFallbackAfterTooLong:true})
  const result=await promise
  expect(result.summary.structuralFallback).toBe(true)
  expect(inputs).toHaveLength(2)
})
it('без флага fallback не включается раньше третьей попытки',async()=>{
  const {inputs,promise}=run([done(body(2000)),done(body(2000)),done(body(40))])
  const result=await promise
  expect(result.summary.structuralFallback).toBeFalsy()
  expect(inputs).toHaveLength(3)
})
