"use client"
/* eslint-disable @next/next/no-img-element -- Request images are local data URIs; image optimization must not upload them. */
import {useState, useRef} from 'react'
import {blockTokens, type RequestBlock} from '@/lib/mcp-hub/agent/request-preview'
import {inspectRequestImage} from '@/lib/mcp-hub/agent/request-image'

export const textBytes = (text: string) => new TextEncoder().encode(text).length
export const formatSize = (n: number) => n < 1024 ? `${n} Б` : n < 1024 ** 2 ? `${(n/1024).toFixed(1)} КБ` : `${(n/1024**2).toFixed(2)} МБ`
export async function copyRequestText(text: string) {await navigator.clipboard.writeText(text)}
const PAGE_SIZE=16384
/** Large base64/text never mounts as a multi-megabyte textarea or highlighted DOM. */
export function RequestContentEditor({value, readOnly, label, onChange}: {value:string; readOnly?:boolean; label:string; onChange:(value:string)=>void}) {
  const [page,setPage]=useState(0)
  const pages=Math.max(1,Math.ceil(value.length/PAGE_SIZE)), index=Math.min(page,pages-1), offset=index*PAGE_SIZE
  return <>
    {pages>1&&<div className="my-2 flex items-center gap-2 text-xs"><button type="button" disabled={!index} onClick={()=>setPage(index-1)}>←</button><label>Фрагмент <input aria-label={`Фрагмент: ${label}`} type="number" min={1} max={pages} className="w-20 rounded border bg-transparent p-1" value={index+1} onChange={e=>setPage(Math.min(pages-1,Math.max(0,Number(e.target.value)-1)))}/></label> из {pages}<button type="button" disabled={index===pages-1} onClick={()=>setPage(index+1)}>→</button></div>}
    <textarea aria-label={label} readOnly={readOnly} className="mt-2 h-48 w-full resize-y rounded border bg-transparent p-2 font-mono text-xs" spellCheck={false} value={value.slice(offset,offset+PAGE_SIZE)} onChange={e=>onChange(value.slice(0,offset)+e.target.value+value.slice(offset+PAGE_SIZE))}/>
  </>
}
export function RequestBlockCard({chatId, block:b, base, expanded, onExpand, onChange, notify}: {chatId:string; block:RequestBlock; base?:RequestBlock; expanded:boolean; onExpand:(open:boolean)=>void; onChange:(block:RequestBlock)=>void; notify:(text:string)=>void}) {
  const [original,setOriginal]=useState<string|null>(null), [loading,setLoading]=useState(false), [imageError,setImageError]=useState(false)
  const file=useRef<HTMLInputElement>(null)
  const changed=base?.content!==b.content
  const info=b.kind==='image' ? inspectRequestImage(b.content) : null
  const mime=info?.mime ?? b.mime
  const imageSource=`data:${mime};base64,${b.content}`
  async function copy(value:string) {try{await copyRequestText(value);notify('Скопировано')}catch{notify('Не удалось скопировать. Выделите текст в редакторе.')}}
  async function loadOriginal() {
    if(original!==null || !b.originalName)return
    setLoading(true)
    try {
      const res=await fetch(`/api/agent/chats/${chatId}/upload?name=${encodeURIComponent(b.originalName)}`)
      if(!res.ok)throw new Error('Исходник недоступен')
      const data=new Uint8Array(await res.arrayBuffer())
      let binary='';for(let i=0;i<data.length;i+=8192)binary+=String.fromCharCode(...data.subarray(i,i+8192))
      setOriginal(btoa(binary))
    }catch(e){notify(String(e))}finally{setLoading(false)}
  }
  async function pin() {
    if(!b.sourceId)return
    try {
      const res=await fetch(`/api/agent/chats/${chatId}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({economyPin:{id:b.sourceId,on:!b.pinned}})})
      const data=await res.json();if(!res.ok)throw new Error(data.error)
      onChange({...b,pinned:!b.pinned});window.dispatchEvent(new CustomEvent('agent-request-stale',{detail:chatId}))
    }catch(error){notify(String(error))}
  }
  async function showSources() {
    setLoading(true)
    try {const res=await fetch(`/api/agent/chats/${chatId}/economy?${b.summaryId?`summary=${b.summaryId}`:`source=${b.sourceId}`}`);const data=await res.json();if(!res.ok)throw new Error(data.error);setOriginal(JSON.stringify({summary:data.summary,sources:data.sources},null,2))}catch(error){notify(String(error))}finally{setLoading(false)}
  }
  async function restoreSummary() {
    try {const res=await fetch(`/api/agent/chats/${chatId}/economy`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({restoreSummary:b.summaryId})});const data=await res.json();if(!res.ok)throw new Error(data.error);window.dispatchEvent(new CustomEvent('agent-request-stale',{detail:chatId}));notify('Оригиналы восстановлены и защищены от автоматического сжатия. Повторное ручное сжатие доступно; ваши флажки «Не сокращать» не изменены.')}catch(error){notify(String(error))}
  }
  function edit(content:string) {
    setImageError(false)
    const next=b.kind==='image'?inspectRequestImage(content):null
    onChange({...b,content,automatic:false,...(b.kind==='image'?{mime:next?.mime??b.mime, dimensions:next?{w:next.w,h:next.h}:undefined,imageTokens:next?.tokens}: {})})
  }
  return <div className={`mb-2 rounded-lg border p-2 ${b.enabled?'':'bg-muted text-muted-foreground'}`}>
    <div className="flex items-start gap-2">
      <input type="checkbox" className="mt-1" aria-label={`Отправлять: ${b.title}`} checked={b.enabled} onChange={e=>onChange({...b,enabled:e.target.checked})}/>
      <button type="button" aria-expanded={expanded} className="flex min-w-0 flex-1 gap-2 text-left" onClick={()=>onExpand(!expanded)}>
        <span aria-hidden="true">{expanded?'▾':'▸'}</span>
        {b.kind==='image'&&<img alt={b.title} src={imageSource} loading="lazy" className="h-14 w-20 shrink-0 object-contain" onError={()=>setImageError(true)} onLoad={()=>setImageError(false)}/>}
        <span className="min-w-0 flex-1"><span className="line-clamp-1 text-sm" title={b.title}>{b.title}</span><span className="block text-xs text-muted-foreground">{b.role&&`${b.role} · `}{formatSize(textBytes(b.content))}{b.kind==='image'?' base64':''} · ≈{blockTokens(b).toLocaleString()} токенов{changed?' · Изменён':''}{!b.enabled?' · Не будет отправлено':''}</span></span>
      </button>
    </div>
    {b.enabled && b.kind==='image' && (!info || imageError) && <p role="alert" className="mt-1 text-xs text-red-500">Картинка не читается. Исправьте или исключите блок.</p>}
    {expanded&&<div className="mt-3 pl-6">
      {(b.kind==='image'||b.attachmentName)&&<p className="mb-2 text-xs">{mime}{info&&` · ${info.w}×${info.h}`}{b.originalBytes!==undefined?` · Исходник: ${formatSize(b.originalBytes)}`:' · Размер исходника неизвестен'}{b.attachmentBytes!==undefined&&` · После обработки: ${formatSize(b.attachmentBytes)}`}{b.kind==='image'&&` · Текущие байты: ${formatSize(Math.max(0,b.content.length*3/4-(b.content.endsWith('==')?2:b.content.endsWith('=')?1:0)))}`}{b.origin&&` · ${b.origin}`}</p>}
      {b.truncatedNote&&<p className="text-xs text-amber-600">{b.truncatedNote}</p>}
      <RequestContentEditor label={`Содержимое: ${b.title}`} value={b.content} readOnly={b.readonly} onChange={edit}/>
      {b.readonly&&<p className="text-xs text-muted-foreground">Идентификаторы и структура вызова защищены. Галочка исключает вызов вместе со связанными результатами.</p>}
      {b.schema&&<details><summary className="text-xs">Схема инструмента · только чтение</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(b.schema,null,2)}</pre></details>}
      <div className="my-2 flex flex-wrap gap-3 text-xs">
        {b.sourceId&&!b.summaryId&&<button type="button" onClick={()=>void showSources()}>Исходный блок</button>}
        {b.sourceId&&!b.summaryId&&<label className="flex gap-2"><input type="checkbox" checked={b.pinned===true} onChange={()=>void pin()}/>Не сокращать</label>}
        {b.summaryId&&<><button type="button" disabled={loading} onClick={()=>void showSources()}>Посмотреть оригиналы</button><button type="button" onClick={()=>void restoreSummary()}>Полная история вместо сводки</button><button type="button" onClick={()=>window.dispatchEvent(new CustomEvent("agent-summary-regenerate",{detail:{chatId,id:b.summaryId}}))}>Пересоздать · расходует токены</button></>}
        <button type="button" onClick={()=>void copy(b.content)}>Копировать {b.kind==='image'?'base64':'текст'}</button>
        {base&&<button type="button" onClick={()=>onChange(base)}>Вернуть исходное</button>}
        {b.kind==='image'&&<><button type="button" onClick={()=>file.current?.click()}>Заменить изображение</button><a href={imageSource} target="_blank" rel="noreferrer">Открыть крупно</a><input ref={file} hidden type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={async e=>{const chosen=e.target.files?.[0];if(!chosen)return;if(chosen.size>10*1024**2){notify('Изображение больше 10 МБ');return}const reader=new FileReader();reader.onload=()=>edit(String(reader.result).split(',')[1]??'');reader.readAsDataURL(chosen);e.target.value=''}}/></>}
      </div>
      {b.sourceId&&original!==null&&!b.attachmentName&&<RequestContentEditor label="Источники сводки" value={original} readOnly onChange={()=>{}}/>}
      {changed&&base&&<details><summary className="text-xs">Сравнить: исходное содержимое</summary><RequestContentEditor label="Исходный блок" readOnly value={base.content} onChange={()=>{}}/></details>}
      {b.attachmentName&&<details onToggle={e=>{if(e.currentTarget.open)void loadOriginal()}}><summary className="text-xs">Исходный файл · base64 для просмотра, в запрос не входит</summary>{!b.originalName?<p className="text-xs">Исходник недоступен для старого вложения.</p>:loading?<p>Загрузка…</p>:original!==null?<><RequestContentEditor readOnly value={original} label={`Base64 исходника: ${b.title}`} onChange={()=>{}}/><button type="button" onClick={()=>void copy(original)}>Копировать base64 исходника</button></>:<button type="button" onClick={()=>void loadOriginal()}>Загрузить исходник</button>}</details>}
    </div>}
  </div>
}
