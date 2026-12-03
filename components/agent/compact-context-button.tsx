"use client"
import {useEffect,useRef,useState} from 'react'
import {Minimize2,Loader2,Square} from 'lucide-react'
import {Tooltip,TooltipContent,TooltipProvider,TooltipTrigger} from '@/components/ui/tooltip'

export function confirmCompactionPinReset() {
  return window.confirm('Снять все закрепления «Не сокращать» в этом чате и повторить сжатие? В старой версии восстановление добавляло такие закрепления автоматически, но отличить их от ваших ручных закреплений невозможно. При успехе будут сняты и ручные закрепления; последние обмены, изображения и незавершённый запрос останутся защищены. Операция расходует токены.')
}

type CompactContextProps={chatId:string;disabled:boolean;onBusy:(busy:boolean)=>void}
export function CompactContextButton(props:CompactContextProps) {
  return <CompactContextControl key={props.chatId} {...props}/>
}
function CompactContextControl({chatId,disabled,onBusy}:CompactContextProps) {
  const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[canResetPins,setCanResetPins]=useState(false),[focusDraft,setFocusDraft]=useState({chatId,text:''})
  const focus=focusDraft.chatId===chatId?focusDraft.text:''
  const controller=useRef<AbortController|null>(null)
  useEffect(()=>()=>{controller.current?.abort()},[chatId])
  async function compact(resetPins=false) {
    if(controller.current || disabled)return
    if(resetPins && !confirmCompactionPinReset())return
    const abort=new AbortController();controller.current=abort
    setBusy(true);onBusy(true);setMessage('');setCanResetPins(false)
    try {
      const response=await fetch(`/api/agent/chats/${chatId}/economy`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({compact:true,...(resetPins?{resetPins:true}:{}),...(focus.trim()?{focus:focus.trim().slice(0,2000)}:{})}),signal:abort.signal})
      const result=await response.json()
      if(!response.ok)throw new Error(result.error??'Не удалось сжать контекст')
      if(abort.signal.aborted)return
      setMessage(result.message);setCanResetPins(result.canResetPins===true);setFocusDraft({chatId,text:''})
      window.dispatchEvent(new CustomEvent('agent-request-stale',{detail:chatId}))
    }catch(error){setMessage(abort.signal.aborted?'Сжатие отменено':error instanceof Error?error.message:String(error))}
    finally{if(controller.current===abort){controller.current=null;setBusy(false);onBusy(false)}}
  }
  async function cancel() {
    controller.current?.abort()
    try {await fetch(`/api/agent/chats/${chatId}/economy`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({cancelCompaction:true})})}
    catch {setMessage('Не удалось подтвердить отмену на сервере')}
  }
  const label=busy?'Отменить сжатие контекста':'Сжать контекст текущей моделью'
  return <span className="inline-flex items-center gap-1">
    <TooltipProvider delay={200}><Tooltip>
      <TooltipTrigger render={<span className="inline-flex" tabIndex={disabled?0:undefined}/> }>
        <button type="button" aria-label={label} disabled={disabled&&!busy} onClick={()=>void(busy?cancel():compact())} className="inline-flex size-6 items-center justify-center rounded hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40">
          {busy?<><Loader2 className="size-3 animate-spin"/><Square className="size-2"/></>:<Minimize2 className="size-3.5"/>}
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm">{label}. Старая история заменяется сводкой в запросах. Последние обмены и оригиналы сохраняются. Если старая история помещается в окно модели, сводка готовится одним запросом. Длинная история делится на части. Операция расходует токены.{message?` ${message}`:''}</TooltipContent>
    </Tooltip></TooltipProvider>
    <input type="text" value={focus} maxLength={2000} disabled={disabled||busy} onChange={event=>setFocusDraft({chatId,text:event.target.value})} onKeyDown={event=>{if(event.key!=='Enter' || event.nativeEvent.isComposing || event.keyCode===229)return;event.preventDefault();void compact()}} aria-label="На чём сфокусировать сводку (необязательно)" placeholder="Фокус сводки" className="h-6 w-32 rounded border border-input bg-background px-1.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"/>
    {message&&<span role="status" className="max-w-64 whitespace-normal text-sm text-muted-foreground">{message}</span>}
    {canResetPins&&<button type="button" disabled={disabled||busy} onClick={()=>void compact(true)} className="rounded text-sm underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40">Снять закрепления и сжать</button>}
  </span>
}
