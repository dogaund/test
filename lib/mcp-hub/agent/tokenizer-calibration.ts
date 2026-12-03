import { encodingForModel, getEncodingNameForModel, type Tiktoken, type TiktokenModel } from 'js-tiktoken'
import { estimateTextTokens } from './token-estimate'
const TOKEN_CORPUS = [
  {kind:'code' as const,text:'export async function load(path: string): Promise<string> {\n  const result = await readFile(path, "utf8");\n  return result.trim();\n}\n'},
  {kind:'json' as const,text:JSON.stringify({name:'read_file',arguments:{path:'/src/engine.ts',start_line:10,end_line:80},ok:true,exitCode:0})},
  {kind:'ascii' as const,text:'The next step is to verify the changed files. Keep the current plan and do not repeat an action without checking its outcome.'},
  {kind:'non-ascii' as const,text:'Сохрани исходные данные полностью. После изменения файла перечитай его и проверь результат тестами. Не повторяй запись ради восстановления результата.'},
  {kind:'code' as const,text:'FAIL tests/context.test.ts\nAssertionError: expected 404 to equal 200\n  at verify (/workspace/tests/context.test.ts:42:8)\nTests: 1 failed, 27 passed\n'},
  {kind:'tools' as const,text:JSON.stringify({name:'edit_file',description:'Edit an existing file without losing unrelated changes.',inputSchema:{type:'object',properties:{path:{type:'string'},old_text:{type:'string'},new_text:{type:'string'}},required:['path','old_text','new_text']}})},
]
const encoders=new Map<string,Tiktoken>()
export function publicTokenizer(model:string):{name:string;count:(text:string)=>number}|undefined {
  try {
    const name=getEncodingNameForModel(model as TiktokenModel)
    let encoder=encoders.get(name)
    if(!encoder){encoder=encodingForModel(model as TiktokenModel);encoders.set(name,encoder)}
    return {name,count:text=>encoder!.encode(text,[],[]).length}
  } catch {return undefined}
}
export function measureTokenCorpus(model:string) {
  const tokenizer=publicTokenizer(model)
  if(!tokenizer)return undefined
  return {source:`js-tiktoken/${tokenizer.name}; UTF-8 corpus v1`,samples:TOKEN_CORPUS.map(sample=>({...sample,estimated:estimateTextTokens(sample.text),actual:tokenizer.count(sample.text)}))}
}
