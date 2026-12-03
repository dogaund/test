"use client"

import { useState } from "react"
import useSWR from "swr"
import { HelpTip } from "./help-tip"
import { Button } from "@/components/ui/button"

type Status = { status: "connected" | "waiting" | "idle" | "error"; error?: string; connection?: { mode: string; label: string } }
const endpoint = "/api/llm-providers/web-auth"

export function WebProviderConnect({ onConnected }: { onConnected: () => void }) {
  const [flow, setFlow] = useState<{ url: string; code: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const { data, mutate } = useSWR<Status>(endpoint, async (url: string) => {
    const response = await fetch(url)
    if (!response.ok) throw new Error("Не удалось проверить вход")
    return response.json()
  }, { refreshInterval: flow ? 3500 : 10000, onSuccess: (result) => {
    if (result.status === "connected" && flow) { setFlow(null); onConnected() }
    if (result.status === "error") { setError(result.error ?? "Ошибка авторизации"); setFlow(null) }
  } })

  async function start() {
    setError(""); setBusy(true)
    try {
      const response = await fetch(endpoint, { method: "POST" })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? "Не удалось начать вход")
      setFlow({ url: result.url, code: result.code })
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Ошибка входа") }
    finally { setBusy(false) }
  }

  async function disconnect() {
    setBusy(true); setError("")
    try {
      const response = await fetch(endpoint, { method: "DELETE" })
      if (!response.ok) throw new Error("Не удалось отключить аккаунт")
      setFlow(null); await mutate(); onConnected()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Ошибка отключения") }
    finally { setBusy(false) }
  }

  async function addExisting() {
    setBusy(true); setError("")
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "import" }) })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? "Не удалось добавить провайдера")
      onConnected()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Ошибка подключения") }
    finally { setBusy(false) }
  }

  return (
    <div className="rounded-md border p-3 space-y-2">
      <div className="inline-flex items-center text-sm font-medium">ChatGPT через браузер<HelpTip>Вход использует код устройства. Разрешите такой вход в настройках безопасности ChatGPT или разрешениях рабочего пространства. Запросы хаба используют показанное ниже соединение; вкладка браузера использует настройки сети самого браузера.</HelpTip></div>
      <p className="text-xs text-muted-foreground">Соединение хаба: {data?.connection?.label ?? "Проверяется…"}</p>
      <p className="text-xs text-muted-foreground">Войдите в аккаунт ChatGPT в отдельной вкладке. Ключ API не нужен; подключение появится в списке провайдеров после входа.</p>
      {flow ? (
        <div className="space-y-2 text-xs">
          <p>Откройте <a className="underline" href={flow.url} target="_blank" rel="noopener noreferrer">страницу входа ChatGPT</a> и введите код <strong className="font-mono select-all">{flow.code}</strong>.</p>
          <p className="text-muted-foreground">Ожидаем завершения авторизации…</p>
        </div>
      ) : data?.status === "connected" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs"><span>Аккаунт подключён</span>
          <div className="flex gap-2"><Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void addExisting()}>Добавить провайдера</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void disconnect()}>Отключить</Button></div></div>
      ) : <Button type="button" size="sm" disabled={busy} onClick={() => void start()}>{busy ? "Подключение…" : "Войти через ChatGPT"}</Button>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  )
}
