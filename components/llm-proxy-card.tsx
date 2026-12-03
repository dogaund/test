"use client"

import { useState } from "react"
import useSWR from "swr"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { HelpTip } from "./help-tip"
import { decodeProxyRows, encodeProxyRows, type ProxyRow } from "@/lib/proxy-form"
import type { LlmProxySettings } from "@/lib/mcp-hub/types"

type Draft = { enabled: boolean; useSystemProxy: boolean; bypassLocalhost: boolean; rows: ProxyRow[] }
type SystemStatus = { source?: string; enabled?: boolean; routes?: string[]; error?: string }
async function loadSystemProxy(): Promise<SystemStatus> {
  const response = await fetch("/api/config/system-proxy", { cache: "no-store" })
  const result = await response.json()
  if (!response.ok) throw Error(result.error ?? "Не удалось определить системный прокси")
  return result
}
async function loadSettings(): Promise<{ llmProxy: LlmProxySettings }> {
  const response = await fetch("/api/config")
  if (!response.ok) throw Error("Не удалось загрузить настройки прокси")
  return response.json()
}
export function LlmProxyCard() {
  const { data, error: loadError, mutate } = useSWR("/api/config", loadSettings, { refreshInterval: 5000 })
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState("")
  const [showPasswords, setShowPasswords] = useState(false)
  const saved = data?.llmProxy ?? { enabled: false, url: "", bypassLocalhost: true }
  const value = draft ?? { enabled: saved.enabled, useSystemProxy: saved.useSystemProxy ?? false, bypassLocalhost: saved.bypassLocalhost, rows: decodeProxyRows(saved.url) }
  const system = useSWR(value.useSystemProxy ? "/api/config/system-proxy" : null, loadSystemProxy, { refreshInterval: 10000, shouldRetryOnError: false })
  function change(patch: Partial<Draft>) { setDraft({ ...value, ...patch }); setNotice("") }
  function rowChange(index: number, patch: Partial<ProxyRow>) { change({ rows: value.rows.map((row, i) => i === index ? { ...row, ...patch } : row) }) }
  async function save() {
    setError(null); setBusy(true)
    try {
      const response = await fetch("/api/config", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ llmProxy: { enabled: value.enabled, useSystemProxy: value.useSystemProxy, bypassLocalhost: value.bypassLocalhost, url: value.useSystemProxy ? saved.url : encodeProxyRows(value.rows) } }) })
      const result = await response.json()
      if (!response.ok) throw Error(result.error ?? `HTTP ${response.status}`)
      await mutate({ ...data, llmProxy: result.llmProxy }, { revalidate: false })
      setDraft(null); setNotice("Сохранено · применяется со следующего запроса")
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false) }
  }
  return <Card><CardHeader><CardTitle className="flex items-center text-sm">Общий прокси LLM<HelpTip>Используется для запросов к API LLM: генерации, списка моделей и проверки лимитов. Для каждого провайдера можно выбрать прямое соединение. MCP-серверы и браузер имеют отдельные подключения.</HelpTip></CardTitle></CardHeader>
    <CardContent className="space-y-4">
      <div className="flex items-center justify-between"><Label htmlFor="llm-proxy-enabled">Использовать общий прокси</Label><Switch id="llm-proxy-enabled" checked={value.enabled} disabled={busy || !data} onCheckedChange={enabled => change({ enabled })} /></div>
      <p className="text-xs text-muted-foreground">{draft ? "Есть несохранённые изменения" : saved.enabled ? "Включён" : "Выключен · запросы идут напрямую"}</p>
      <div className="flex items-center justify-between gap-3"><Label htmlFor="llm-proxy-system" className="flex items-center">Использовать системный прокси<HelpTip>Windows: настройки прокси пользователя, от имени которого запущен хаб. Адрес и порт перечитываются автоматически, обычно без прав администратора. Поддерживаются ручной системный прокси и его исключения; PAC/WPAD пока не поддерживается. Вне Windows используются переменные HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY процесса хаба. Системный прокси относится к компьютеру хаба.</HelpTip></Label><Switch id="llm-proxy-system" checked={value.useSystemProxy} disabled={busy || !data} onCheckedChange={useSystemProxy => change({ useSystemProxy })} /></div>
      {value.useSystemProxy && <div className="space-y-2 rounded-lg border p-3 text-xs" role="status">
        {system.isLoading ? <p>Определение системного прокси…</p> : system.error ? <p className="text-destructive">{system.error.message}</p> : system.data && <><p className="text-muted-foreground">{system.data.source === "windows" ? "Настройки Windows текущего пользователя" : "Переменные окружения процесса хаба"}</p>{system.data.enabled ? system.data.routes?.map(route => <p key={route} className="break-all font-mono">{route}</p>) : <p>Системный прокси выключен · запросы пойдут напрямую</p>}</>}
        <Button size="sm" variant="outline" disabled={system.isValidating} onClick={() => void system.mutate()}>Обновить адрес</Button>
      </div>}
      {!value.useSystemProxy && value.rows.map((row, index) => <fieldset key={index} className="space-y-3 rounded-lg border p-3" disabled={busy || !data}>
        <legend className="px-1 text-xs">{row.route ? `Для ${row.route.toUpperCase()}` : "Подключение"}</legend>
        <div className="flex items-center gap-2"><Label htmlFor={`proxy-address-${index}`} className="text-xs">Адрес и порт</Label><HelpTip>Например: http://127.0.0.1:8080 или socks5://127.0.0.1:1080. Логин и пароль вводятся отдельно.</HelpTip></div>
        <Input id={`proxy-address-${index}`} value={row.address} onChange={event => rowChange(index, { address: event.target.value })} placeholder="http://127.0.0.1:8080" autoComplete="off" spellCheck={false} className="font-mono text-xs" />
        <details open={row.username || row.password ? true : undefined}><summary className="cursor-pointer text-xs text-muted-foreground">Авторизация прокси</summary><div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="space-y-1"><Label htmlFor={`proxy-user-${index}`} className="text-xs">Логин</Label><Input id={`proxy-user-${index}`} autoComplete="off" value={row.username} onChange={event => rowChange(index, { username: event.target.value })} /></div>
          <div className="space-y-1"><Label htmlFor={`proxy-password-${index}`} className="text-xs">Пароль</Label><Input id={`proxy-password-${index}`} type={showPasswords ? "text" : "password"} autoComplete="new-password" value={row.password} onChange={event => rowChange(index, { password: event.target.value })} /><button type="button" className="text-xs underline" aria-pressed={showPasswords} onClick={() => setShowPasswords(v => !v)}>{showPasswords ? "Скрыть пароль" : "Показать пароль"}</button></div>
        </div></details>
      </fieldset>)}
      <details><summary className="cursor-pointer text-xs text-muted-foreground">Дополнительные параметры</summary><div className="mt-3 space-y-3">
        <div className="flex items-center justify-between gap-2"><Label htmlFor="llm-proxy-local" className="text-xs">Локальные LLM подключать напрямую</Label><Switch id="llm-proxy-local" disabled={busy || !data} checked={value.bypassLocalhost} onCheckedChange={bypassLocalhost => change({ bypassLocalhost })} /></div>
        {!value.useSystemProxy && (value.rows.length === 1 && !value.rows[0].route ? <Button variant="outline" size="sm" disabled={busy || !data} onClick={() => change({ rows: ["http", "https", "socks"].map(route => ({ ...value.rows[0], route })) })}>Разные прокси для HTTP / HTTPS / SOCKS</Button> : <Button variant="outline" size="sm" disabled={busy || !data} onClick={() => change({ rows: [{ ...value.rows.find(row => row.route === "https") ?? value.rows[0], route: "" }] })}>Один прокси для всех запросов</Button>)}
      </div></details>
      {(error || loadError) && <p role="alert" className="text-xs text-destructive">{error ?? String(loadError)}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2"><span role="status" className="mr-auto text-xs text-muted-foreground">{notice}</span>{draft && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setDraft(null); setError(null) }}>Отмена</Button>}<Button size="sm" disabled={!draft || busy || !data} onClick={() => void save()}>{busy ? "Сохранение…" : "Сохранить"}</Button></div>
    </CardContent>
  </Card>
}
