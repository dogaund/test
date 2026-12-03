"use client"
import {useEffect,useState} from 'react'
import useSWR from 'swr'
export function TokenEconomyControl({chatId}:{chatId:string}) {
  const {data,mutate,error:loadError}=useSWR(`/api/agent/chats/${chatId}/economy`,async url=>{const r=await fetch(url);if(!r.ok)throw new Error('Не удалось загрузить настройки');return r.json()},{refreshInterval:5000})
  async function dismissInterruption() {
    const response=await fetch(`/api/agent/chats/${chatId}/economy`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({acknowledgeInterruption:true})})
    if(response.ok)await mutate()
  }
  const [clock,setClock]=useState(0)
  useEffect(()=>{const timer=setInterval(()=>setClock(Date.now()),5000);return()=>clearInterval(timer)},[])
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  async function toggle(on:boolean) {
    setBusy(true);setError('')
    try {
      const res=await fetch(`/api/agent/chats/${chatId}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({tokenEconomy:on})})
      const body=await res.json();if(!res.ok)throw new Error(body.error)
      await mutate()
      window.dispatchEvent(new CustomEvent('agent-request-stale',{detail:chatId}))
    }catch(e){setError(String(e))}finally{setBusy(false)}
  }
  const percentage=(tokens:number)=>data?.policy?.L>0?Math.round(100*tokens/data.policy.L):0
  return <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
    <label className="flex items-center gap-2"><input type="checkbox" checked={data?.enabled===true} disabled={!data||busy} onChange={e=>void toggle(e.target.checked)}/>Экономия токенов</label>
    <span className="text-muted-foreground" title="Порог рассчитан автоматически из окна модели, резерва вывода и цен кэша">{data?.enabled ? data.policy ? `Экономия: порог ${data.policy.T.toLocaleString()} (${percentage(data.policy.T)}%), цель ${data.policy.R.toLocaleString()}, сейчас ${(data.estimatedInput??0).toLocaleString()} (${percentage(data.estimatedInput??0)}%) · ${data.policy.owner==='provider'?`провайдер ${data.providerName??''}`:'локально'}` : `Включено: ${data.status}` : `Выключена · сжатие только у границы окна${data?.policy ? ` (${data.policy.L.toLocaleString()})` : ''}`}</span>
    <button type="button" className="underline" onClick={()=>window.dispatchEvent(new CustomEvent('hub-open-tab',{detail:'savings'}))}>Настройки</button>
    {data?.preparation?.status==='interrupted'&&!data?.preparation?.acknowledgedAt&&!data?.display?.length&&clock>0&&clock-data.preparation.updatedAt<60_000&&<span role="status" className="w-full text-amber-600">Запрос сводки был прерван перезапуском. Исходные сообщения сохранены. <button type="button" className="underline" onClick={()=>void dismissInterruption()}>Понятно</button></span>}
    {data?.preparation?.status==='running'&&<span role="status" className="w-full text-muted-foreground">Сводка готовится…</span>}
    {data?.metrics&&data.enabled&&<details className="w-full text-muted-foreground"><summary>Последняя подготовка: ≈{data.metrics.before} → {data.metrics.afterSummary} ток.</summary>
      <p>{data.metrics.status}. Создание сводок: вход {data.metrics.inputTokens}, выход {data.metrics.outputTokens} ток.; запросов {data.metrics.requests}. Неудачные запросы: оценка входа {data.metrics.estimatedFailedInputTokens}, выход неизвестен. Основные запросы: вход {data.metrics.workerInputTokens??0}, выход {data.metrics.workerOutputTokens??0}. Суммарно предотвращённый вход ≈{data.metrics.estimatedSavedInputTokens??0}. Экономия входа — оценка, не фактический счёт провайдера.</p></details>}
    {data?.ledger?.events?.length>0&&<details className="w-full text-muted-foreground"><summary>Журнал сжатий · {data.ledger.events.length}</summary><ol className="mt-2 flex max-h-56 flex-col gap-2 overflow-auto">{data.ledger.events.slice().reverse().map((event:{id:string;at:number;reason:string;engine:string;before:number;after:number;cost:number|null;stages:string[];prefixRewriteTokens?:number;compactionCost?:number;compactionSaved?:number;rereadAfterCompaction?:number;recallMiss?:number})=><li key={event.id}><time dateTime={new Date(event.at).toISOString()}>{new Date(event.at).toLocaleTimeString('ru-RU')}</time> · {event.reason} · {event.engine} · {event.before.toLocaleString('ru-RU')} → {event.after.toLocaleString('ru-RU')} ток. · стоимость {event.cost===null?'неизвестна':`${event.cost.toFixed(6)} USD`}<p>{event.stages.join(' → ')}</p>{(event.prefixRewriteTokens!==undefined||event.compactionCost!==undefined||event.compactionSaved!==undefined||event.rereadAfterCompaction!==undefined||event.recallMiss!==undefined)&&<p>{[event.prefixRewriteTokens!==undefined&&`перезапись префикса ${event.prefixRewriteTokens.toLocaleString('ru-RU')} ток.`,event.compactionCost!==undefined&&`полная цена ${event.compactionCost.toFixed(6)} USD`,event.compactionSaved!==undefined&&`сэкономлено ${event.compactionSaved.toFixed(6)} USD`,event.rereadAfterCompaction!==undefined&&`перечитано файлов ${event.rereadAfterCompaction}`,event.recallMiss!==undefined&&`промахов recall ${event.recallMiss}`].filter(Boolean).join(' · ')}</p>}</li>)}</ol><p className="mt-2">Чистая экономия: {data.ledger.netSavings===null?data.ledger.pendingRewrite?'ожидается стоимость первой перезаписи кэша':'неизвестна: не все тарифы доступны':`≈${Number(data.ledger.netSavings).toFixed(6)} USD`}. Вычтены сжатия и первая перезапись кэша. Это консервативная оценка по тарифу cache read, не счёт провайдера.</p></details>}
    {data?.ledger?.available===false&&<span role="status" className="w-full text-muted-foreground">{data.ledger.error}</span>}
    {(error||loadError)&&<span role="alert" className="text-destructive">{error||loadError.message}</span>}
  </div>
}
