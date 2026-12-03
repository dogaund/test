"use client"
import {useEffect, useState, useRef, type ReactNode} from 'react'
import {blockTokens, selectionError, normalizeDependencies, rebaseRequestBlocks, reconcileRequestBlocks, type RequestBlock, type RequestSelection} from '@/lib/mcp-hub/agent/request-preview'
import {inspectRequestImage} from '@/lib/mcp-hub/agent/request-image'
import type {AgentAttachment} from '@/lib/mcp-hub/agent/types'
import {useRequestMetrics} from "./use-request-metrics"
import {CompactContextButton,confirmCompactionPinReset} from "./compact-context-button"
import {RequestContextMeter} from "./request-context-meter"
import {ContextUsage} from "./context-usage"
import {measureRequestBlocks, type RequestMetrics} from '@/lib/mcp-hub/agent/request-metrics'
import {RequestBlockCard, RequestContentEditor, formatSize, textBytes, copyRequestText} from './request-block-card'
import {RefreshCw, RotateCcw, ChevronsDownUp, Undo2, Redo2, type LucideIcon} from 'lucide-react'
import {Tooltip, TooltipContent, TooltipProvider, TooltipTrigger} from '@/components/ui/tooltip'

function RequestAction({label, icon: Icon, disabled, onClick}: {label: string; icon: LucideIcon; disabled?: boolean; onClick: () => void}) {
  return <TooltipProvider delay={200}><Tooltip>
    <TooltipTrigger render={<span className="inline-flex" tabIndex={disabled ? 0 : undefined}/> }>
      <button type="button" aria-label={label} disabled={disabled} onClick={onClick} className="inline-flex size-8 items-center justify-center rounded border hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"><Icon className="size-4" aria-hidden="true"/></button>
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip></TooltipProvider>
}

type Draft={original:RequestBlock[]; blocks:RequestBlock[]; maxOutput?:number; reviewEachStep?:boolean}
// Request bodies live in bounded tab memory, never localStorage.
const drafts=new Map<string,Draft>()
function saveDraft(id:string,draft:Draft) {
  drafts.delete(id);drafts.set(id,draft)
  let used=0
  for(const [key,value] of [...drafts].reverse()) {
    used+=value.blocks.reduce((n,b)=>n+b.content.length*2,0)
    if(key!==id && (used>64*1024**2 || drafts.size>10))drafts.delete(key)
  }
}
function problemFor(blocks:RequestBlock[]) {
  return selectionError(blocks)|| (blocks.some(b=>b.enabled&&b.kind==='image'&&!inspectRequestImage(b.content))?'Изображение не читается. Исправьте или исключите его.':'')
}
function GroupCheck({blocks,onChange}:{blocks:RequestBlock[];onChange:(enabled:boolean)=>void}) {
  const ref=useRef<HTMLInputElement>(null), count=blocks.filter(b=>b.enabled).length
  useEffect(()=>{if(ref.current)ref.current.indeterminate=count>0&&count<blocks.length},[count,blocks.length])
  return <input ref={ref} type="checkbox" aria-label="Включить группу" checked={count===blocks.length} onChange={e=>onChange(e.target.checked)}/>
}
export function RequestEditor({chatId,text,attachments,planMode,model,reasoningEffort,resetKey,onTextChange,onChange,onBlocked,canSend,onSend,streaming,modelControls,toolbarExtra,contextRevision=0}: {
  contextRevision?:number;chatId:string;text:string;attachments:AgentAttachment[];planMode:boolean;model:string|null;reasoningEffort?:string|number|null;resetKey:number
  onTextChange:(text:string)=>void;onChange:(selection:RequestSelection|undefined)=>void;onBlocked:(blocked:boolean)=>void;canSend:boolean;onSend:()=>void;streaming:boolean;modelControls?:ReactNode;toolbarExtra?:ReactNode
}) {
  const [compactionBusy,setCompactionBusy]=useState(false)
  const [open,setOpen]=useState(false),[active,setActive]=useState(drafts.has(chatId)),[blocks,setBlocks]=useState<RequestBlock[]>([]),[revision,setRevision]=useState('')
  const [source,setSource]=useState<RequestBlock[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[refresh,setRefresh]=useState(0)
  const [filter,setFilter]=useState(''),[view,setView]=useState('all'),[expanded,setExpanded]=useState<Set<string>>(new Set())
  const [tab,setTab]=useState<'blocks'|'json'|'journal'>('blocks'),[wire,setWire]=useState(''),[wireBytes,setWireBytes]=useState<number|null>(null),[wireBusy,setWireBusy]=useState(false),[wireError,setWireError]=useState(''),[wireRefresh,setWireRefresh]=useState(0)
  const pendingSave=useRef(drafts.has(chatId)),resetExclusions=useRef(false)
  const [journal,setJournal]=useState<Array<{id:string;at:number;provider:string;model:string;bytes:number;revision?:string;runId?:string;reason?:string;bodyHash?:string}>>([]),[record,setRecord]=useState('')
  const [limits,setLimits]=useState<{contextPolicy?:{L:number;T:number;R:number;B:number;C:number};estimatedInput?:number;estimateSource?:string;ephemeralState?:string;contextTokens?:number;maxOutputTokens?:number;ignored?:number;economy?:{summaryEnabled:boolean;cacheEnabled:boolean;needsSummary:boolean;before:number;afterRules:number;afterSummary:number;status:string};ignoredRecords?:Array<{role:string;text:string}>}>({}),[maxOutput,setMaxOutput]=useState<number|undefined>(drafts.get(chatId)?.maxOutput),[reviewEachStep,setReviewEachStep]=useState(drafts.get(chatId)?.reviewEachStep??false)
  const [undoCount,setUndoCount]=useState(0),[redoCount,setRedoCount]=useState(0)
  const [summaryBusy,setSummaryBusy]=useState(false),[pinResetTarget,setPinResetTarget]=useState<{chatId:string;resetKey:number}|null>(null)
  const canResetPins=pinResetTarget?.chatId===chatId && pinResetTarget.resetKey===resetKey
  const summaryAbort=useRef<AbortController|null>(null)
  const metrics = useRequestMetrics({chatId,text,attachments,planMode,model,reasoningEffort,revision:contextRevision,streaming,enabled:!active||streaming})
  const original=useRef<RequestBlock[]>([]),current=useRef<RequestBlock[]>([]),undo=useRef<RequestBlock[][]>([]),redo=useRef<RequestBlock[][]>([]),reset=useRef(resetKey),trigger=useRef<HTMLButtonElement>(null)
  useEffect(()=>()=>{summaryAbort.current?.abort()},[chatId,resetKey])
  useEffect(()=>{
    if(reset.current!==resetKey) {
      drafts.delete(chatId);original.current=[];current.current=[];undo.current=[];redo.current=[];reset.current=resetKey
      pendingSave.current=false;resetExclusions.current=false
      setBlocks([]);setSource([]);setRevision('');setOpen(false);setActive(false);setError('');setWire('');setWireError('');setBusy(false);setWireBusy(false);onBlocked(false);return
    }
    if(!active||streaming)return
    onBlocked(true)
    const abort=new AbortController()
    queueMicrotask(()=>{if(!abort.signal.aborted)setBusy(true)})
    const timer=setTimeout(async()=>{
      try {
        const res=await fetch(`/api/agent/chats/${chatId}/request-preview`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,attachments,planMode}),signal:abort.signal})
        const data=await res.json();if(!res.ok)throw new Error(data.error)
        if(abort.signal.aborted)return
        const previous=drafts.get(chatId)
        const next=rebaseRequestBlocks(previous?.original??[],previous?.blocks??[],data.blocks)
        const normalized=normalizeDependencies(next)
        original.current=data.blocks.map((b:RequestBlock)=>({...b,enabled:true}));current.current=normalized;setSource(original.current);setBlocks(normalized);setRevision(data.revision);setLimits(data);setError('')
        if(previous && previous.original.some((b,i)=>b.id!==data.blocks[i]?.id || b.content!==data.blocks[i]?.content))setNotice('Контекст обновлён. Выбор и правки сохранены для совпавших блоков.')
        saveDraft(chatId,{original:data.blocks,blocks:normalized,maxOutput,reviewEachStep})
        onChange({revision:data.revision,edits:normalized.map(({id,enabled,content,automatic})=>({id,enabled,content,automatic})),maxOutputTokens:maxOutput,reviewEachStep})
        onBlocked(!!problemFor(normalized))
      }catch(e){if(!abort.signal.aborted){setError(String(e));onBlocked(true)}}finally{if(!abort.signal.aborted)setBusy(false)}
    },250)
    return()=>{clearTimeout(timer);abort.abort()}
    // Output settings do not affect the base revision, and are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[chatId,text,attachments,planMode,model,reasoningEffort,contextRevision,resetKey,active,refresh,streaming,onChange,onBlocked])
  useEffect(()=>{
    const stale=(e:Event)=>{if((e as CustomEvent).detail===chatId){setNotice('Состав устарел. Обновляю контекст, сохраняя правки.');setRefresh(n=>n+1)}}
    window.addEventListener('agent-request-stale',stale)
    const timer=open&&!streaming?setInterval(()=>setRefresh(n=>n+1),15000):undefined
    return()=>{window.removeEventListener('agent-request-stale',stale);clearInterval(timer)}
  },[chatId,open,streaming])
  useEffect(()=>{
    if(!open)return
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){setOpen(false);trigger.current?.focus()}}
    window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)
  },[open])
  const total=blocks.reduce((n,b)=>n+blockTokens(b),0),baseTotal=source.reduce((n,b)=>n+blockTokens(b),0)
  const output=maxOutput??limits.maxOutputTokens??4096,remaining=limits.contextTokens!==undefined?limits.contextTokens-total-output:undefined
  const problem=problemFor(blocks)||(remaining!==undefined&&remaining<0?'Контекст переполнен: исключите крупные блоки или уменьшите резерв ответа.':'')
  const overLimit=remaining!==undefined&&remaining<0
  useEffect(()=>{if(compactionBusy)onBlocked(true);else if(!active||!busy&&!error)onBlocked(active&&!!problem)},[active,busy,error,problem,onBlocked,compactionBusy])
  function selection(next:RequestBlock[],outputLimit=maxOutput,review=reviewEachStep):RequestSelection {return {revision,edits:next.map(({id,enabled,content,automatic})=>({id,enabled,content,automatic})),maxOutputTokens:outputLimit,reviewEachStep:review}}
  function update(next:RequestBlock[],remember=true) {
    const normalized=reconcileRequestBlocks(current.current,next)
    if(normalized.filter(b=>!b.enabled).length>next.filter(b=>!b.enabled).length)setNotice('Связанные вызовы и результаты исключены вместе.')
    if(remember){undo.current.push(current.current);redo.current=[];while(undo.current.length>20||undo.current.reduce((n,entry)=>n+entry.reduce((sum,b)=>sum+b.content.length*2,0),0)>8*1024**2)undo.current.shift()}
    setUndoCount(undo.current.length);setRedoCount(redo.current.length)
    const message=normalized.find(b=>b.current&&b.group==='Сообщение'&&b.kind==='text'),before=current.current.find(b=>b.id===message?.id)
    if(message&&before&&message.content!==before.content){onTextChange(message.content);onBlocked(true);setBusy(true)}
    pendingSave.current=true;setWireBusy(true);setWireError('');onBlocked(true)
    setWireBytes(null);current.current=normalized;setBlocks(normalized);saveDraft(chatId,{original:original.current,blocks:normalized,maxOutput,reviewEachStep});onChange(selection(normalized))
  }
  function outputSettings(value:number|undefined,review:boolean) {
    setMaxOutput(value);setReviewEachStep(review);saveDraft(chatId,{original:original.current,blocks:current.current,maxOutput:value,reviewEachStep:review});onChange({...selection(current.current),maxOutputTokens:value,reviewEachStep:review})
  }
  async function prepareSummary(removeId?:string,resetPins=false) {
    if(summaryAbort.current || streaming)return
    if(resetPins && !confirmCompactionPinReset())return
    setPinResetTarget(null)
    const abort=new AbortController()
    summaryAbort.current=abort
    setSummaryBusy(true);setBusy(true);onBlocked(true);setNotice(removeId?'Пересоздание сводки через SUMMARY…':'Сжатие старой истории текущей моделью…')
    try {
      const res=removeId ? await fetch(`/api/agent/chats/${chatId}/request-preview`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,attachments,planMode,prepareSummary:true,regenerateId:removeId}),signal:abort.signal}) : await fetch(`/api/agent/chats/${chatId}/economy`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({compact:true,...(resetPins?{resetPins:true}:{})}),signal:abort.signal})
      const data=await res.json();if(!res.ok)throw new Error(data.error)
      if(abort.signal.aborted)return
      setPinResetTarget(data.canResetPins===true?{chatId,resetKey}:null)
      setNotice(data.message??'Подготовка завершена. Обновляю состав.');setRefresh(n=>n+1);window.dispatchEvent(new CustomEvent('agent-request-stale',{detail:chatId}))
    }catch(error){setNotice(abort.signal.aborted?'Подготовка сводки отменена':String(error));onBlocked(false)}finally{
      if(summaryAbort.current===abort){summaryAbort.current=null;setSummaryBusy(false);setBusy(false)}
    }
  }
  async function loadJournal(id?: string, copyEntry = false) {
    try {
      const query = id ? `?request=${encodeURIComponent(id)}` : ''
      const res = await fetch(`/api/agent/chats/${chatId}/request-preview${query}`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.error)
      if (!id) {
        setJournal(data.requests)
        return
      }
      const json = JSON.stringify(data.request, null, 2)
      if (!copyEntry || !(await copy(json))) setRecord(json)
    } catch (error) {
      setNotice(String(error))
    }
  }

  async function copy(text: string) {
    try {
      await copyRequestText(text)
      setNotice('Скопировано')
      return true
    } catch {
      setNotice('Копирование недоступно. Выделите текст в открытой записи.')
      return false
    }
  }
  useEffect(()=>{
    if(!active||streaming||busy||!revision)return
    const abort=new AbortController();onBlocked(true)
    queueMicrotask(()=>{if(!abort.signal.aborted){setWireBusy(true);setWireError('')}})
    const timer=setTimeout(async()=>{
      try{
        const res=await fetch(`/api/agent/chats/${chatId}/request-preview`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,attachments,planMode,includeBody:open&&tab==='json',persistExclusions:pendingSave.current,resetExclusions:resetExclusions.current,selection:{revision,edits:blocks.map(({id,enabled,content,automatic})=>({id,enabled,content,automatic})),maxOutputTokens:maxOutput}}),signal:abort.signal})
        const data=await res.json();if(!res.ok)throw new Error(data.error)
        if(!abort.signal.aborted){
          pendingSave.current=false;resetExclusions.current=false
          const projected:RequestBlock[]=blocks.map(b=>(data.updates??[]).find((x:RequestBlock)=>x.id===b.id)??b)
          if(data.updates?.length){const next=projected;current.current=next;setBlocks(next);saveDraft(chatId,{original:original.current,blocks:next,maxOutput,reviewEachStep});onChange({revision,edits:next.map(({id,enabled,content,automatic})=>({id,enabled,content,automatic})),maxOutputTokens:maxOutput,reviewEachStep})}
          setWire(open&&tab==='json' ? data.providerBody?JSON.stringify(data.providerBody,null,2):JSON.stringify({model:'auto',blocks:projected.filter(b=>b.enabled)},null,2) : '');setWireBytes(data.wireBytes);onBlocked(!!problemFor(projected)||overLimit)}
      }catch(e){if(!abort.signal.aborted){setWire('');setWireError(e instanceof Error?e.message:String(e));onBlocked(true);if(String(e).includes('изменился'))setRefresh(n=>n+1)}}finally{if(!abort.signal.aborted)setWireBusy(false)}
    },200)
    return()=>{abort.abort();clearTimeout(timer)}
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[active,streaming,open,tab,busy,revision,blocks,maxOutput,chatId,text,attachments,planMode,wireRefresh])
  const changed=blocks.filter(b=>{const base=source.find(x=>x.id===b.id);return base&&(base.content!==b.content||base.enabled!==b.enabled)}).length,excluded=blocks.filter(b=>!b.enabled).length
  useEffect(()=>{
    const regenerate=(event:Event)=>{
      const detail=(event as CustomEvent).detail
      if(detail?.chatId!==chatId)return
      if(busy||streaming||changed>0||excluded>0){setNotice('Для пересоздания сначала верните автоматический состав или завершите текущий ход.');return}
      void prepareSummary(detail.id)
    }
    window.addEventListener('agent-summary-regenerate',regenerate)
    return()=>window.removeEventListener('agent-summary-regenerate',regenerate)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[chatId,busy,streaming,changed,excluded,text,attachments,planMode])
  const metricsFromEditor=active&&!!revision&&!streaming
  const displayedMetrics:RequestMetrics|null=metricsFromEditor ? {...measureRequestBlocks(blocks),contextTokens:limits.contextTokens,maxOutputTokens:output,source:"preview"} : metrics.data
  const metricsBusy=metricsFromEditor ? busy : metrics.busy
  const metricsError=metricsFromEditor ? error : metrics.error
  const groups=[...new Set(blocks.map(b=>b.group))]
  return <div className="mb-2">
    <div className="flex flex-wrap items-center gap-2"><ContextUsage metrics={displayedMetrics} busy={metricsBusy} error={metricsError} stale={streaming&&displayedMetrics?.source!=="live"} expanded={open} buttonRef={trigger} onClick={()=>{setActive(true);setOpen(!open)}}/><RequestContextMeter metrics={displayedMetrics} busy={metricsBusy} stale={streaming&&displayedMetrics?.source!=="live"} error={metricsError} action={<CompactContextButton key={chatId} chatId={chatId} disabled={streaming||busy} onBusy={setCompactionBusy}/>}/>{toolbarExtra}</div>
    {open&&<section role="dialog" aria-modal="false" aria-label="Состав запроса" className="fixed inset-0 z-50 flex flex-col border bg-background shadow-xl md:inset-y-3 md:left-auto md:right-3 md:w-[min(720px,85vw)] md:resize-x md:overflow-auto md:rounded-xl" style={{minWidth:320}}>
      <header className="flex flex-wrap items-center gap-2 border-b p-3"><strong className="mr-auto">Состав следующего запроса</strong><button type="button" onClick={()=>{setOpen(false);trigger.current?.focus()}}>Закрыть ✕</button>
        <p className="w-full text-xs text-muted-foreground">{busy||wireBusy?'Подготовка…':error||wireError?'Нужно обновить':changed?'Готов · есть изменения':'Готов к отправке'} · {model??'Автовыбор'} · Рассуждение: {reasoningEffort??'по умолчанию'}</p>
        {modelControls}
        {(['blocks','json','journal'] as const).map(t=><button key={t} type="button" className={`rounded border px-2 py-1 text-xs ${tab===t?'bg-muted':''}`} onClick={()=>{setTab(t);if(t==='journal')void loadJournal()}}>{t==='blocks'?'Блоки':t==='json'?'JSON запроса':'Журнал'}</button>)}
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-3" aria-busy={busy}>
        {busy&&<p role="status" className="mb-2 text-xs">Обновление состава…</p>}{error&&<p role="alert" className="text-red-500">{error} <button type="button" onClick={()=>setRefresh(n=>n+1)}>Повторить</button></p>}
        {limits.economy&&<div className="mb-3 rounded border p-2 text-xs">
          <p>Автоматическая экономия: {limits.economy.status} · Исходно ≈{limits.economy.before} · После правил ≈{limits.economy.afterRules} · После сводки ≈{limits.economy.afterSummary}</p>
          {summaryBusy&&<button type="button" className="mt-2 rounded border p-2" onClick={()=>summaryAbort.current?.abort()}>Отменить подготовку</button>}
          <button type="button" className="mt-2 rounded border p-2" disabled={busy||streaming||changed>0||excluded>0} onClick={()=>void prepareSummary()}>Сжать старую историю текущей моделью</button>
          {(changed>0||excluded>0)&&<p>Для изменённого состава сводка будет подготовлена при отправке и показана для проверки.</p>}
        </div>}
        {tab==='blocks'&&<>
          {limits.contextPolicy&&<div className="rounded border p-2 text-xs" aria-label="Бюджет контекста">L: {limits.contextPolicy.L.toLocaleString()} · T: {limits.contextPolicy.T.toLocaleString()} · R: {limits.contextPolicy.R.toLocaleString()} · B: {limits.contextPolicy.B.toLocaleString()} · C: {limits.contextPolicy.C.toLocaleString()}<br/>Оценка: {limits.estimatedInput?.toLocaleString()} · {limits.estimateSource}</div>}
          {limits.ephemeralState&&<details className="rounded border p-2 text-xs"><summary>Состояние задачи — эфемерно</summary><pre className="whitespace-pre-wrap">{limits.ephemeralState}</pre></details>}
          <div className="mb-3 flex flex-wrap gap-2 text-xs"><input aria-label="Поиск блоков" className="w-full rounded border bg-transparent p-2" placeholder="Поиск по имени и тексту…" value={filter} onChange={e=>setFilter(e.target.value)}/>
            <select aria-label="Фильтр блоков" value={view} onChange={e=>setView(e.target.value)} className="rounded border bg-background p-1"><option value="all">Все блоки</option><option value="enabled">Только включённые</option><option value="changed">Только изменённые</option><option value="large">Крупные (≥1000 токенов)</option></select>
            <RequestAction label="Обновить" icon={RefreshCw} disabled={busy||streaming} onClick={()=>setRefresh(n=>n+1)}/><RequestAction label="Вернуть автоматический состав" icon={RotateCcw} disabled={busy||streaming} onClick={()=>{resetExclusions.current=true;update(original.current)}}/><RequestAction label="Свернуть всё" icon={ChevronsDownUp} onClick={()=>setExpanded(new Set())}/>
            <RequestAction label="Отменить" icon={Undo2} disabled={!undoCount||busy||streaming} onClick={()=>{const previous=undo.current.pop();if(previous){redo.current.push(current.current);update(previous,false)}}}/><RequestAction label="Повторить" icon={Redo2} disabled={!redoCount||busy||streaming} onClick={()=>{const next=redo.current.pop();if(next){undo.current.push(current.current);update(next,false)}}}/>
          </div>
          <fieldset disabled={busy||streaming}>
          {groups.map(group=>{
            const members=blocks.filter(b=>b.group===group),visible=members.filter(b=>`${b.title} ${b.kind==='image'?'':b.content}`.toLowerCase().includes(filter.toLowerCase())&&(view==='all'||view==='enabled'&&b.enabled||view==='changed'&&source.some(x=>x.id===b.id&&(x.content!==b.content||x.enabled!==b.enabled))||view==='large'&&blockTokens({...b,enabled:true})>=1000))
            if(!visible.length)return null
            return <fieldset key={group} className="mb-4 min-w-0"><legend className="mb-2 flex gap-2 font-medium"><GroupCheck blocks={members} onChange={enabled=>update(blocks.map(b=>b.group===group?{...b,enabled}:b))}/>{group}<span className="text-xs font-normal">{members.filter(b=>b.enabled).length}/{members.length} · ≈{members.reduce((n,b)=>n+blockTokens(b),0).toLocaleString()} ток.</span></legend>
              {visible.map(b=><RequestBlockCard key={b.id} chatId={chatId} block={b} base={source.find(x=>x.id===b.id)} expanded={expanded.has(b.id)} onExpand={value=>setExpanded(prev=>{const next=new Set(prev);if(value)next.add(b.id);else next.delete(b.id);return next})} onChange={block=>update(blocks.map(x=>x.id===block.id?block:x))} notify={setNotice}/>)}</fieldset>
          })}
          <div className="flex flex-wrap gap-3 text-xs"><button type="button" onClick={()=>update(blocks.map(b=>({...b,enabled:true})))}>Включить всё</button><button type="button" onClick={()=>update(blocks.map(b=>({...b,enabled:false})))}>Исключить всё</button><label>Резерв ответа <input type="number" aria-label="Лимит токенов ответа" className="w-24 rounded border bg-transparent p-1" min={1} max={limits.maxOutputTokens??128000} placeholder={String(limits.maxOutputTokens??'авто')} value={maxOutput??''} onChange={e=>outputSettings(e.target.value?Math.max(1,Math.min(limits.maxOutputTokens??128000,Number(e.target.value))):undefined,reviewEachStep)}/></label></div>
          <label className="mt-3 flex gap-2 text-xs"><input type="checkbox" checked={reviewEachStep} onChange={e=>outputSettings(maxOutput,e.target.checked)}/>Проверять каждый шаг: остановиться перед каждым следующим обращением к модели.</label>
          </fieldset>
          {!!limits.ignored&&<details className="mt-3 text-xs"><summary>Не входят в запрос: {limits.ignored} служебных записей</summary>Подтверждения действий и заметки интерфейса не передаются модели.{limits.ignoredRecords?.map((entry,i)=><details key={i} className="mt-2"><summary>{entry.role} · {entry.text.split('\n')[0]?.slice(0,100)}</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{entry.text}</pre></details>)}</details>}
        </>}
        {tab==='json'&&<><p className="mb-2 text-xs text-muted-foreground">{model?'Тело для выбранной модели, собрано тем же сериализатором, что и при отправке. Авторизации здесь нет.':'Предварительный состав: точный формат станет известен после автовыбора модели. Он сохраняется в журнале.'}</p>{wireBusy||busy?<p role="status">Сборка JSON…</p>:wireError?<p role="alert" className="text-sm text-red-500">{wireError} <button type="button" className="underline" onClick={()=>setWireRefresh(n=>n+1)}>Повторить загрузку JSON</button></p>:wire?<><button type="button" onClick={()=>void copy(wire)}>Копировать JSON</button><RequestContentEditor value={wire} readOnly label="JSON запроса" onChange={()=>{}}/></>:<p role="status" className="text-sm">{streaming?'Предпросмотр обновится после завершения хода. Фактически отправленные запросы доступны в журнале.':'JSON ещё не загружен.'} <button type="button" disabled={streaming} className="underline" onClick={()=>setWireRefresh(n=>n+1)}>Загрузить JSON</button></p>}</>}
        {tab === 'journal' && <>
          <p className="text-xs text-muted-foreground">
            Фактически отправленные тела последних 20 попыток, включая повторные. Запись не означает успешный ответ.
            Изображения хранятся по хешу без повторного копирования.
          </p>
          <button type="button" onClick={() => void loadJournal()}>Обновить журнал</button>
          {!journal.length && <p>Записей пока нет.</p>}
          {journal.map(r => (
            <div key={r.id} className="my-2 flex items-center gap-2 rounded border">
              <button type="button" className="min-w-0 flex-1 break-words p-2 text-left text-xs" onClick={() => void loadJournal(r.id)}>
                {new Date(r.at).toLocaleString()} · {r.provider}/{r.model} · {formatSize(r.bytes)}
                <span className="block break-all">{r.reason} · Версия {r.revision?.slice(0, 12) ?? 'автоматическая'} · Ход {r.runId?.slice(0, 8) ?? '—'}</span>
              </button>
              <button
                type="button"
                className="mr-2 shrink-0 rounded border px-2 py-1 text-xs hover:bg-muted"
                aria-label={`Копировать запрос от ${new Date(r.at).toLocaleString()}`}
                onClick={() => void loadJournal(r.id, true)}
              >Копировать</button>
            </div>
          ))}
          {record && <>
            <button type="button" onClick={() => void copy(record)}>Копировать запрос</button>
            <textarea
              aria-label="Запись отправки"
              readOnly
              wrap="off"
              spellCheck={false}
              className="mt-2 h-48 w-full resize-y rounded border bg-transparent p-2 font-mono text-xs"
              value={record}
            />
          </>}
        </>}
      </div>
      <footer className="border-t p-3 text-sm"><div className="flex flex-wrap items-center gap-2"><strong className="mr-auto">Вход ≈{total.toLocaleString()} · Ответ до {output.toLocaleString()}</strong><button type="button" disabled={!canSend||busy||wireBusy||!!problem||streaming} onClick={onSend} className="rounded bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50">Отправить</button></div>
        <p className="mt-1 text-xs">{blocks.filter(b=>b.enabled).length}/{blocks.length} блоков · {wireBytes!==null?`HTTP-тело: ${formatSize(wireBytes)}`:`Содержимое: ${formatSize(blocks.filter(b=>b.enabled).reduce((n,b)=>n+textBytes(b.content)+(b.schema?textBytes(JSON.stringify(b.schema)):0),0))}`} · Δ ≈{(total-baseTotal).toLocaleString()} ток.</p>
        {limits.contextTokens?<><progress aria-label="Входные данные в контекстном окне" className="mt-2 h-2 w-full" value={Math.min(total,limits.contextTokens)} max={limits.contextTokens}/><p className="text-xs">Окно {limits.contextTokens.toLocaleString()} · Вход ≈{total.toLocaleString()} · Резерв ответа {output.toLocaleString()} · Свободно после резерва ≈{Math.max(0,remaining??0).toLocaleString()}</p></>:<p className="text-xs">Лимит окна уточняется после автовыбора модели. Оценка изображений приблизительная.</p>}
        {problem&&blocks.length>0&&<p role="alert" className="text-xs text-red-500">{problem}</p>}{wireError&&tab!=='json'&&<p role="alert" className="text-xs text-red-500">{wireError} <button type="button" className="underline" onClick={()=>setWireRefresh(n=>n+1)}>Повторить загрузку состава</button></p>}{notice&&<p role="status" className="text-xs">{notice}</p>}
        {canResetPins&&<button type="button" disabled={busy||summaryBusy||streaming||changed>0||excluded>0} onClick={()=>void prepareSummary(undefined,true)} className="rounded text-sm underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40">Снять закрепления и сжать</button>}
      <p className="mt-1 text-xs text-muted-foreground">Исключения сохраняются для следующих запросов этого чата. Вернуть их можно галочками или автоматическим составом. Правки текста действуют на текущий ход.</p>
      </footer>
    </section>}
  </div>
}
