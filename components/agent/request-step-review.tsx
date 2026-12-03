"use client"
import {useState,useEffect} from 'react'
import useSWR from 'swr'
import {blockTokens, reconcileRequestBlocks, selectionError, type RequestReview, type RequestBlock} from '@/lib/mcp-hub/agent/request-preview'
import {inspectRequestImage} from '@/lib/mcp-hub/agent/request-image'
import {RequestBlockCard, RequestContentEditor, copyRequestText} from './request-block-card'
const pendingDrafts=new Map<string,RequestBlock[]>()
export function RequestStepReview({chatId,active,onStop}:{chatId:string;active:boolean;onStop:()=>void}) {
  const fetcher=async (url:string)=>{const res=await fetch(url);if(!res.ok)throw new Error('Не удалось проверить ожидающий запрос');return res.json()}
  const {data:status,mutate}=useSWR<{reviewId:string|null}>(active?`/api/agent/chats/${chatId}/request-preview?pending=1`:null,fetcher,{refreshInterval:2000,revalidateOnFocus:true})
  const {data}=useSWR<{review:RequestReview|null}>(active&&status?.reviewId?`/api/agent/chats/${chatId}/request-preview?pending=1&full=1&reviewId=${encodeURIComponent(status.reviewId)}`:null,fetcher,{revalidateOnFocus:false})
  if(!active||!data?.review)return null
  return <ReviewPanel key={data.review.id} chatId={chatId} review={data.review} onStop={onStop} onAccepted={()=>void mutate()}/>
}
function ReviewPanel({chatId,review,onStop,onAccepted}:{chatId:string;review:RequestReview;onStop:()=>void;onAccepted:()=>void}) {
  const [blocks,setBlocks]=useState(pendingDrafts.get(review.id)??review.blocks),[open,setOpen]=useState(true),[expanded,setExpanded]=useState<Set<string>>(new Set()),[busy,setBusy]=useState(false),[error,setError]=useState(''),[json,setJson]=useState(''),[output,setOutput]=useState(review.maxOutputTokens)
  useEffect(()=>{const key=(e:KeyboardEvent)=>{if(e.key==='Escape')setOpen(false)};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)},[])
  function update(next:RequestBlock[]) {const value=reconcileRequestBlocks(blocks,next);setBlocks(value);pendingDrafts.set(review.id,value);while(pendingDrafts.size>3)pendingDrafts.delete(pendingDrafts.keys().next().value!);setJson('')}
  const total=blocks.reduce((n,b)=>n+blockTokens(b),0)
  const problem=selectionError(blocks,false)||(blocks.some(b=>b.enabled&&b.kind==='image'&&!inspectRequestImage(b.content))?'Повреждённое изображение':total+output>review.contextTokens?'Запрос превышает контекст модели':'')
  async function submit(inspect=false) {
    if(problem)return
    setBusy(true);setError('')
    try {
      const res=await fetch(`/api/agent/chats/${chatId}/request-preview`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reviewId:review.id,inspect,selection:{revision:review.id,edits:blocks.map(({id,content,enabled,automatic})=>({id,content,enabled,automatic})),maxOutputTokens:output}})})
      const data=await res.json();if(!res.ok)throw new Error(data.error)
      if(inspect)setJson(JSON.stringify(data.providerBody??{blocks:blocks.filter(b=>b.enabled)},null,2))
      else {pendingDrafts.delete(review.id);onAccepted()}
    }catch(e){setError(String(e))}finally{setBusy(false)}
  }
  if(!open)return <button type="button" className="m-3 rounded border p-2 text-sm" onClick={()=>setOpen(true)}>Запрос ожидает проверки · {review.model} · Открыть состав</button>
  return <section role="dialog" aria-label="Проверка шага агента" className="fixed inset-0 z-[60] flex flex-col border bg-background shadow-xl md:inset-y-3 md:left-auto md:right-3 md:w-[min(720px,85vw)] md:rounded-xl">
    <header className="flex flex-wrap items-center gap-2 border-b p-3"><strong className="mr-auto">Проверка перед обращением к модели</strong><button type="button" onClick={()=>setOpen(false)}>Свернуть</button><p className="w-full break-all text-xs">{review.model} · Версия {review.id.slice(0,12)} · Генерация ещё не запущена</p><button type="button" disabled={busy||!!problem} onClick={()=>void submit(true)}>Показать точный JSON</button><button type="button" onClick={()=>setExpanded(new Set())}>Свернуть блоки</button></header>
    <fieldset disabled={busy} className="min-h-0 flex-1 overflow-auto p-3">{blocks.map(b=><RequestBlockCard key={b.id} chatId={chatId} block={b} base={review.blocks.find(x=>x.id===b.id)} expanded={expanded.has(b.id)} onExpand={value=>setExpanded(prev=>{const next=new Set(prev);if(value)next.add(b.id);else next.delete(b.id);return next})} onChange={block=>update(blocks.map(x=>x.id===block.id?block:x))} notify={setError}/>)}
      {json&&<><button type="button" onClick={()=>void copyRequestText(json).catch(()=>setError('Копирование недоступно'))}>Копировать JSON</button><RequestContentEditor value={json} readOnly label="JSON шага" onChange={()=>{}}/></>}
    </fieldset>
    <footer className="border-t p-3 text-sm"><p>Вход ≈{total.toLocaleString()} · Окно {review.contextTokens.toLocaleString()}</p><label className="text-xs">Ответ до <input aria-label="Лимит ответа шага" type="number" min={1} max={review.maxOutputTokens} value={output} className="m-2 w-24 rounded border bg-transparent p-1" onChange={e=>setOutput(Math.max(1,Math.min(review.maxOutputTokens,Number(e.target.value))))}/> токенов</label>{(error||problem)&&<p role="alert" className="text-xs text-red-500">{error||problem}</p>}
      <div className="mt-2 flex gap-3"><button type="button" disabled={busy||!!problem} onClick={()=>void submit()} className="rounded bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50">{busy?'Проверка…':'Отправить этот шаг'}</button><button type="button" onClick={onStop}>Остановить ход</button></div>
      <p className="mt-1 text-xs text-muted-foreground">Следующий шаг снова остановится для проверки. Исключённые данные не возвращаются при повторах.</p>
    </footer>
  </section>
}
