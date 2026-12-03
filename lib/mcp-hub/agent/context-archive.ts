import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { messageMeasure } from './context-budget'
const contextViews=new Map<string,ChatMessage[]>()
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getHubHome } from '../cache-dir'
import type { ChatMessage } from '../protocol'
import { sourceId } from './summary-selection'
import {resolveScreenshotJpegQuality,resolveScreenshotMaxWidth} from '../config'
import {readHubConfig} from './core/policy/settings-snapshot'
import {cleanResultTextDetailed,filterConsoleNoise,filterLogSince,planListCap} from '../result-cleanup'
import {ToolClassifier} from '../tool-classes'
import {ScreenshotDiff} from '../image-diff'
import {economyHash} from './token-economy-store'
import {classifyWriteCall} from '../delegate/file-edits'
import {effectiveCalls,toolParts} from '../effective-calls'
import {FILE_READ_RE,normalizeReadRange,readPaths} from './file-observations'
import { REPEAT_READ_LIMIT, REPEAT_READ_NOTE } from './core/tool-result-ingestor'
export { REPEAT_READ_LIMIT, REPEAT_READ_NOTE }
import { releaseRecallPins } from './context-recall'
import { materializeWorkingSet } from './working-set'

export function directory(chatId: string) {
  if (!/^[\w-]+$/.test(chatId)) throw new Error('Некорректный чат')
  return path.join(getHubHome(), 'agent', 'context', chatId)
}
const CONTEXT_ARCHIVE_QUOTA=500*1024**2
const CONTEXT_ARCHIVE_TTL=30*24*60*60*1000
interface RetentionOptions { quotaBytes?:number; ttlMs?:number; now?:number; reserve?:{name:string;bytes:number} }
function retentionVictims(entries:Array<{name:string;bytes:number;at:number}>,options:RetentionOptions):string[] {
  const quota=options.quotaBytes??CONTEXT_ARCHIVE_QUOTA,ttl=options.ttlMs??CONTEXT_ARCHIVE_TTL,now=options.now??Date.now()
  if(!Number.isFinite(quota)||quota<0||!Number.isFinite(ttl)||ttl<0)throw new Error('Некорректная квота или TTL архива')
  const current=entries.filter(entry=>entry.name!==options.reserve?.name)
  const evictable=current.filter(entry=>/^[a-f0-9]{8,64}\.json$/.test(entry.name)).sort((a,b)=>a.at-b.at)
  const fixed=current.filter(entry=>!evictable.includes(entry)).reduce((sum,entry)=>sum+entry.bytes,0)+(options.reserve?.bytes??0)
  if(fixed>quota)throw new Error('Рабочий вид и новый источник превышают квоту архива; исходная история сохранена')
  let total=fixed+evictable.reduce((sum,entry)=>sum+entry.bytes,0)
  const victims:string[]=[]
  for(const entry of evictable)if(now-entry.at>ttl || total>quota){victims.push(entry.name);total-=entry.bytes}
  return victims
}
function pruneSync(chatId:string,options:RetentionOptions={}) {
  const dir=directory(chatId)
  if(!fs.existsSync(dir))return
  const entries=fs.readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isFile() && entry.name.endsWith('.json')).map(entry=>{const stat=fs.statSync(path.join(dir,entry.name));return {name:entry.name,bytes:stat.size,at:stat.mtimeMs}})
  for(const name of retentionVictims(entries,options))fs.rmSync(path.join(dir,name),{force:true})
}
export async function pruneContextArchive(chatId:string,options:RetentionOptions={}) {
  const dir=directory(chatId)
  let files:string[]
  try{files=await fsp.readdir(dir)}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error}
  const entries=(await Promise.all(files.filter(name=>name.endsWith('.json')).map(async name=>{try{const stat=await fsp.lstat(path.join(dir,name));return stat.isFile()?{name,bytes:stat.size,at:stat.mtimeMs}:null}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error}}))).filter((entry):entry is {name:string;bytes:number;at:number}=>entry!==null)
  await Promise.all(retentionVictims(entries,options).map(name=>fsp.rm(path.join(dir,name),{force:true})))
}
export function saveContextView(chatId: string, messages: ChatMessage[], opts: { automatic?: boolean } = {}): void {
  const dir = directory(chatId); fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'view.json'), temporary = `${file}.${randomUUID()}.tmp`
  const views = releaseRecallPins(messages.filter(message => !message.economyState && message.economyOriginals?.length)).map(message => opts.automatic ? { ...message, economyAutomatic: true } : message)
  const json=JSON.stringify({version:2,views})
  pruneSync(chatId,{reserve:{name:'view.json',bytes:Buffer.byteLength(json)}})
  try { fs.writeFileSync(temporary, json, { mode: 0o600 }); fs.renameSync(temporary, file); contextViews.set(dir,views) }
  finally { fs.rmSync(temporary, { force: true }) }
}
const writes = new Map<string, Promise<void>>()
async function queueWrite(chatId: string, action: () => Promise<void>): Promise<void> {
  const operation = (writes.get(chatId) ?? Promise.resolve()).catch(() => {}).then(action)
  writes.set(chatId, operation)
  try { await operation } finally { if (writes.get(chatId) === operation) writes.delete(chatId) }
}
export async function archiveContextAsync(chatId: string, message: ChatMessage): Promise<void> {
  const dir = directory(chatId), id = sourceId(message), json = JSON.stringify(releaseRecallPins([message])[0])
  if (!/^[\w-]+$/.test(id)) throw new Error('Некорректный источник')
  await queueWrite(chatId, async () => {
    await fsp.mkdir(dir, { recursive: true })
    const file = path.join(dir, `${id}.json`)
    await pruneContextArchive(chatId,{reserve:{name:`${id}.json`,bytes:Buffer.byteLength(json)}})
    try { await fsp.access(file); return } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const temporary = `${file}.${randomUUID()}.tmp`
    try { await fsp.writeFile(temporary, json, { mode: 0o600 }); await fsp.rename(temporary, file) }
    finally { await fsp.rm(temporary, { force: true }) }
  })
}
export async function readArchivedContextAsync(chatId: string, id: string): Promise<ChatMessage | undefined> {
  if (!/^[\w-]+$/.test(id)) return undefined
  await writes.get(chatId)
  try { return JSON.parse(await fsp.readFile(path.join(directory(chatId), `${id}.json`), 'utf8')) as ChatMessage }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}
export async function saveContextViewAsync(chatId: string, messages: ChatMessage[], opts: { automatic?: boolean } = {}): Promise<void> {
  const dir = directory(chatId), views = releaseRecallPins(messages.filter(message => !message.economyState && message.economyOriginals?.length)).map(message => opts.automatic ? { ...message, economyAutomatic: true } : message)
  const json = JSON.stringify({ version: 2, views })
  await queueWrite(chatId, async () => {
    await fsp.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'view.json'), temporary = `${file}.${randomUUID()}.tmp`
    await pruneContextArchive(chatId,{reserve:{name:'view.json',bytes:Buffer.byteLength(json)}})
    try { await fsp.writeFile(temporary, json, { mode: 0o600 }); await fsp.rename(temporary, file); contextViews.set(dir, views) }
    finally { await fsp.rm(temporary, { force: true }) }
    if (contextViews.size > 100) contextViews.delete(contextViews.keys().next().value!)
  })
}

function applyViews(messages:ChatMessage[],views:ChatMessage[],includeAutomatic=true):ChatMessage[] {
  const current=new Map(messages.map(message=>[sourceId(message),message]))
  const replacements=new Map<string,ChatMessage>(),removed=new Set<string>()
  for(const view of views) {
    // ТЗ-5 (S1 аудита): автоматические представления экономии не живут дольше
    // самой экономии — при выключённом чекбоксе «Экономия токенов» провайдер
    // получает полные сообщения (и превью совпадает с фактическим запросом).
    if(!includeAutomatic && view.economyAutomatic)continue
    const originals=view.economyOriginals??[]
    if(!originals.length || !originals.every(original=>{const message=current.get(sourceId(original));return message && !message.economyPinned && messageMeasure(original).hash===messageMeasure(message).hash}))continue
    replacements.set(sourceId(originals[0]),view)
    for(const original of originals.slice(1))removed.add(sourceId(original))
  }
  return messages.flatMap(message=>removed.has(sourceId(message))?[]:[replacements.get(sourceId(message))??message])
}
export function restoreContextView(chatId:string,messages:ChatMessage[],includeAutomatic=true):ChatMessage[] {
  const dir=directory(chatId)
  if(!contextViews.has(dir)) {
    try {const saved=JSON.parse(fs.readFileSync(path.join(dir,'view.json'),'utf8'));contextViews.set(dir,saved.version===2 && Array.isArray(saved.views)?saved.views:[])}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;contextViews.set(dir,[])}
  }
  return materializeWorkingSet(applyViews(messages,contextViews.get(dir)!,includeAutomatic))
}
export async function restoreContextViewAsync(chatId:string,messages:ChatMessage[],includeAutomatic=true,pins:string[]=[]):Promise<ChatMessage[]> {
  const dir=directory(chatId)
  if(!contextViews.has(dir)) {
    try {const saved=JSON.parse(await fsp.readFile(path.join(dir,'view.json'),'utf8'));contextViews.set(dir,saved.version===2 && Array.isArray(saved.views)?saved.views:[])}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;contextViews.set(dir,[])}
  }
  // ТЗ-АРХ-1 (Этап 6.1, §3.3): одноразовая t=0-миграция старых чатов (до
  // c22): не-ingested tool-результаты чистятся ОДИН раз при загрузке и
  // помечаются economyIngested — ретро-контур applyExistingEconomyStable +
  // stableEconomyView удалён. Идемпотентно: помеченные сообщения повторно
  // не мигрируют; чистый результат сохранится на диске ближайшим финалом
  // хода (finishRun), при сбое — миграция просто повторится.
  const legacyNeeds = messages.some(message=>message.role==='tool' && !message.economyIngested)
  if(legacyNeeds) {
    const migrated = migrateLegacyMessages(messages, pins).map(message=>message.role==='tool' && !message.economyIngested ? {...message, economyIngested:true} : message)
    return materializeWorkingSet(applyViews(migrated,contextViews.get(dir)!,includeAutomatic))
  }
  return materializeWorkingSet(applyViews(messages,contextViews.get(dir)!,includeAutomatic))
}

const SHELL_TOOL_RE=/^(run_command|bash|exec_command|execute_command)$/i

/**
 * ARCH5 §3.4 п.5: разовая t=0-миграция старых чатов (без economyIngested: true)
 * при загрузке вида — перенесена сюда из удалённого token-economy-existing.ts
 * (ретро-контур давно удалён; единственный потребитель — restoreContextView*).
 */
/** Per-request state: previews, other chats and MCP clients cannot poison a baseline. */
export function migrateLegacyMessages(messages:ChatMessage[],pins:string[]):ChatMessage[] {
  const config=readHubConfig(), classifier=new ToolClassifier(config.observationTools)
  const screenshots=new ScreenshotDiff(false)
  screenshots.setOptions({diffEnabled:config.screenshotDiff!==false,maxWidth:resolveScreenshotMaxWidth(config.screenshotMaxWidth),jpegQuality:resolveScreenshotJpegQuality(config.screenshotJpegQuality)})
  const previous=new Map<string,{id:string;at:number;ordinal?:number;epoch?:number;repeats?:number}>()
  let toolOrdinal=0,epoch=0
  const calls=new Map(messages.flatMap(m=>(m.toolCalls??[]).map(c=>[c.id,c] as const)))
  // c17 (аудит c16, D-05): авто-пинки не считаются «текущим запросом» и в
  // ретро-контуре существующей экономики.
  const currentUser=messages.findLastIndex(m=>m.role==='user' && !m.toolName && !m.economySummary && !m.economyAutoKick)
  const signedCycle=currentUser>=0 && messages.slice(currentUser).some(m=>m.thinkingBlocks?.length || m.reasoningState?.thinkingBlocks?.length)
  const screenshotIds=messages.flatMap((m,index)=>m.images?.length && m.toolName ? [index] : [])
  const recentScreenshots=new Set(screenshotIds.slice(-3))
  return messages.map((m,index)=>{
    const id=m.economySource ?? economyHash({role:m.role,content:m.content,toolCallId:m.toolCallId,images:m.images})
    let ordinal=0
    if(m.role==='tool') {
      ordinal=++toolOrdinal
      const executed=calls.get(m.toolCallId??'')
      if(executed && effectiveCalls(executed).some(c=>classifyWriteCall(c.name,c.arguments) || SHELL_TOOL_RE.test(toolParts(c.name).tool)))epoch++
    }
    if(m.economyPinned || pins.includes(id) || m.economySummary || signedCycle && index>=currentUser) return m
    // ТЗ-5 (Ingest t=0): сообщение, почищенное при рождении, уже финально —
    // ретро-контур его не перекрашивает (побайтовая стабильность префикса).
    // Единственное исключение — «изображение постарело» (окно последних трёх
    // скриншотов): замена ровно один раз на скриншот, как и раньше.
    if(m.economyIngested) {
      if(m.images?.length && m.toolName && !recentScreenshots.has(index)) {
        return {...m,images:undefined,content:m.content+`\n[Старое изображение опущено; исторический источник ${id}; recall {id:"${id}",images:true}. Для текущего состояния сделай новый снимок.]`,economySource:id,economyOriginals:m.economyOriginals??[m]}
      }
      return m
    }
    let content=m.content,images=m.images
    const originalCall=calls.get(m.toolCallId??'')
    const inner=originalCall ? effectiveCalls(originalCall) : []
    const name=inner.length===1 ? inner[0].name : m.toolName??''
    const {server,tool}=toolParts(name)
    const classified=(method:'isConsole'|'isNetwork'|'isList'|'isObservation'|'isScreenshot') => (inner.length ? inner : [{name,arguments:{}}]).every(call=>{const parts=toolParts(call.name);return classifier[method](parts.server,parts.tool)})
    if(m.role==='tool' && (m.economyError || m.content.startsWith('ОШИБКА ИНСТРУМЕНТА:') || originalCall && classifyWriteCall(originalCall.name,originalCall.arguments)))return m
    if(images?.length && m.toolName && !recentScreenshots.has(index)) {
      return {...m,images:undefined,content:content+`\n[Старое изображение опущено; исторический источник ${id}; recall {id:"${id}",images:true}. Для текущего состояния сделай новый снимок.]`,economySource:id,economyOriginals:[m]}
    }
    if(m.role==='tool') {
      const call=calls.get(m.toolCallId??'')
      if(m.economyError || m.content.startsWith('ОШИБКА ИНСТРУМЕНТА:') || call && classifyWriteCall(call.name,call.arguments)) return m
      if(config.cleanResults!==false) content=cleanResultTextDetailed(content).text
      if(config.noiseFilter!==false && classified('isConsole')) content=filterConsoleNoise(content)
      const previousKey=economyHash({name,args:calls.get(m.toolCallId??'')?.arguments,content})
      const seen=previous.get(previousKey)
      const fullRead=inner.length===1 && FILE_READ_RE.test(tool) && readPaths(inner[0]).length>0 && Object.keys(normalizeReadRange(inner[0].arguments)).length===0
      if(config.dedupResults!==false && seen && (fullRead || classified('isObservation'))) {
        if(fullRead && seen.ordinal!==undefined && seen.epoch===epoch) {
          seen.repeats=(seen.repeats??0)+1
          content=`[файл не менялся с вызова #${seen.ordinal}; содержимое — recall:${seen.id}]`
          if(seen.repeats>=REPEAT_READ_LIMIT)content+=`\n${REPEAT_READ_NOTE}`
        } else content=`[recall:${seen.id} duplicate]`
      }
      else previous.set(previousKey,{id,at:m.economyAt??0,ordinal,epoch})
      if(config.logSinceAuto!==false && (classified('isConsole')||classified('isNetwork'))) {
        const last=previous.get(name)
        if(last?.at)content=filterLogSince(content,last.at).text
        previous.set(name,{id,at:m.economyAt??0})
      }
      if(config.listMaxRows && classified('isList')) {
        const plan=planListCap(content,config.listMaxRows)
        if(plan)content=`${plan.head}\n[recall:${id} hidden=${plan.hiddenRows}L]`
      }
      const cap=config.maxResultChars
      // Ревью c4 (P1, «длинный вывод»): обрезка «голова + хвост», а не только
      // начало — итог и ошибки MCP-результатов почти всегда в конце, как у
      // консольного вывода в bash-tool (правка 2 ревью c3).
      if(cap && cap>0 && content.length>cap){
        const half=Math.floor(cap/2)
        const head=content.slice(0,half),tail=content.slice(-half)
        content=`${head}\n[recall:${id} скрыто ${content.length-2*half>0?content.length-2*half:0} символов середины; полный текст — recall]\n${tail}`
      }
    }
    if(images?.length && name && classified('isScreenshot')) {
      const next:typeof images=[]
      for(const image of images) {
        const result=screenshots.process(server,tool,'selected-history',image.data,image.mimeType)
        if(result.action==='unchanged')content+='\n'+result.note
        else if('data' in result && result.data) {next.push({data:result.data,mimeType:result.mimeType??image.mimeType});if(result.note)content+='\n'+result.note}
        else next.push(image)
      }
      images=next
    }
    return content!==m.content || images!==m.images ? {...m,content,images,economySource:id,economyOriginals:m.economyOriginals??[m]} : m
  })
}
