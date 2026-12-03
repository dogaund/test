"use client"
import { HelpTip } from "./help-tip"
import {useState} from 'react'
import useSWR from 'swr'
import {Card,CardHeader,CardTitle,CardContent} from './ui/card'
import {ECONOMY_RANGES,type TokenEconomySettings} from '@/lib/mcp-hub/agent/token-economy-settings'
import type {EconomyPresetId,EconomyStages} from '@/lib/mcp-hub/defaults/economy-presets'
// ARCH6 §4.4 / ARCH7 7.6b: пресет стадий сжатия + тонкие ручки (≤ 6). Стадии вручную — «Своя настройка».
type PresetView={id:EconomyPresetId;label:string;description:string;stages:EconomyStages}
const labels:Partial<Record<keyof TokenEconomySettings,string>>={
  artifactQuotaMb:'Квота артефактов чата, МБ',keepExchanges:'Свежих обменов без сокращения',resultTokens:'Лимит результата, ток.',triggerPercent:'Порог запуска сводки, %',targetPercent:'Целевое заполнение, %',minSourceTokens:'Минимальный объём истории, ток.',maxRequests:'Запросов сводки на ход',timeoutSeconds:'Срок подготовки, секунд',
}
export function TokenEconomySettingsCard() {
  const {data,mutate,error}=useSWR('/api/agent/token-economy',async url=>{const res=await fetch(url);if(!res.ok)throw new Error('Ошибка загрузки профиля');return res.json()},{refreshInterval:10000})
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[customOpen,setCustomOpen]=useState(false)
  const p:TokenEconomySettings|undefined=data?.profile
  const presets:PresetView[]=Array.isArray(data?.presets)?data.presets:[]
  const custom=p?.preset==='custom'||customOpen
  async function patch(value:Partial<TokenEconomySettings>) {
    setBusy(true);setNotice('')
    try {const res=await fetch('/api/agent/token-economy',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:p?.revision,patch:value})});const body=await res.json();if(!res.ok)throw new Error(body.error);await mutate();setNotice('Сохранено; применяется со следующей подготовки запроса.')}catch(e){setNotice(String(e))}finally{setBusy(false)}
  }
  function check(key:keyof TokenEconomySettings,label:string) {return <label className="flex items-center gap-2 py-1"><input type="checkbox" disabled={busy} checked={p?.[key]===true} onChange={e=>void patch({[key]:e.target.checked})}/>{label}</label>}
  function numbers(keys:Array<keyof TokenEconomySettings>) {return <div className="grid gap-2 sm:grid-cols-2">{keys.map(key=><label className="flex flex-col gap-1 text-xs" key={key}>{labels[key]}<input key={`${key}-${p?.revision}`} type="number" className="rounded border bg-transparent p-2" disabled={busy} min={ECONOMY_RANGES[key]?.[0]} max={ECONOMY_RANGES[key]?.[1]} defaultValue={Number(p?.[key])} onBlur={e=>{const n=Number(e.target.value);if(e.target.value&&Number.isFinite(n)&&n!==p?.[key])void patch({[key]:n})}}/></label>)}</div>}
  function choosePreset(id:EconomyPresetId) {
    if(id==='custom'){setCustomOpen(true);return}
    setCustomOpen(false);void patch({preset:id})
  }
  const selected=presets.find(item=>item.id===(custom?'custom':p?.preset))
  return <Card><CardHeader><CardTitle>История Coding Agent</CardTitle><p className="text-xs text-muted-foreground">Контекст чата · применяется при включённой галочке «Экономия токенов» под сообщением.</p></CardHeader><CardContent className="space-y-3 text-sm">
    {error&&<p role="alert">{String(error)}</p>}{!p?<p>Загрузка…</p>:<>
      <div className="flex items-end gap-2"><label className="flex flex-1 flex-col gap-1">Пресет сжатия истории<select aria-label="Пресет сжатия истории" className="rounded border bg-background p-2" disabled={busy} value={custom?'custom':p.preset} onChange={e=>choosePreset(e.target.value as EconomyPresetId)}>{presets.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></label><HelpTip>Пресет задаёт стадии сжатия: сокращение правилами, структурированную сводку и движок компакции. Ручки ниже — тонкая настройка порогов поверх пресета.</HelpTip></div>
      {selected&&<p className="text-xs text-muted-foreground">{selected.description}</p>}
      {custom&&<details open className="space-y-2 rounded border p-3"><summary className="cursor-pointer text-xs">Стадии сжатия (своя настройка)</summary>
        <div className="flex items-center">{check('rules','Сокращение правилами')}<HelpTip>Убирает точные повторы и сокращает старые результаты без запросов к LLM.</HelpTip></div>
        {check('summary','Структурированная сводка')}
        <label className="flex flex-col gap-1">Движок сжатия<select className="rounded border bg-background p-2" disabled={busy} value={p.compactionEngine==='auto'?'provider':(p.compactionEngine??'local')} onChange={e=>void patch({compactionEngine:e.target.value as 'provider'|'local'})}><option value="provider">Провайдер (если поддерживается)</option><option value="local">Локально</option></select></label>
      </details>}
      <label className="flex flex-col gap-1">Порог сжатия<select className="rounded border bg-background p-2" disabled={busy} value={p.thresholdMode??'auto'} onChange={e=>void patch({thresholdMode:e.target.value as 'auto'|'manual',...(e.target.value==='manual' && p.targetPercent>=p.triggerPercent ? {triggerPercent:70,targetPercent:40} : {})})}><option value="auto">Автоматически по возможностям модели</option><option value="manual">Вручную</option></select></label>
      {p.thresholdMode==='manual'&&numbers(['triggerPercent','targetPercent'])}
      {numbers(['keepExchanges','resultTokens'])}<p className="text-xs text-muted-foreground">Лимит результата: 0 — автоматически. Полные результаты доступны через recall.</p>
      {numbers(['artifactQuotaMb'])}
      {p.summary&&<><p className="text-xs text-muted-foreground">Создание сводки расходует токены отдельного пула SUMMARY. Исходная история сохраняется.</p>
      <p className="text-xs">Пул: {data.poolStatus}. <button type="button" className="underline" onClick={()=>window.dispatchEvent(new CustomEvent('hub-open-tab',{detail:'workers:pools'}))}>Настроить модели сводки</button></p>
      <details className="space-y-2 rounded border p-3"><summary className="cursor-pointer text-xs">Параметры и бюджет сводки</summary><p className="text-xs text-muted-foreground">Бюджет токенов не ограничен приложением: используются доступное окно и предел вывода модели. Число запросов, срок подготовки и квоты провайдера остаются ограниченными.</p>{numbers(['minSourceTokens','maxRequests','timeoutSeconds'])}{check('cache','Повторно использовать актуальные сводки')}</details></>}
      <div className="flex items-center">{check('defaultEnabled','Включать экономию в новых чатах')}<HelpTip>Существующие чаты сохраняют своё состояние. Запуск серверов, разрешения и квоты остаются общими настройками хаба.</HelpTip></div>
      <details className="text-xs"><summary>Расход SUMMARY</summary><p>Запросов: {data.totals.requests}; вход: {data.totals.inputTokens}; выход: {data.totals.outputTokens}; ошибок: {data.totals.failures}; попаданий в кэш: {data.totals.cacheHits}. Оценка входа неудачных запросов: {data.totals.estimatedFailedInputTokens}; их выход неизвестен. Предотвращённый вход основных запросов ≈{data.totals.estimatedSavedInputTokens} токенов. Известная часть стоимости SUMMARY по заданным тарифам: {Number(data.totals.configuredSummaryCost).toFixed(6)}; запросов с неизвестной стоимостью: {data.totals.unknownCostRequests}.</p></details>
    </>}{notice&&<p role="status" className="text-xs">{notice}</p>}
  </CardContent></Card>
}
