"use client"
import { HelpTip } from "./help-tip"

import { useState } from "react"
import useSWR from "swr"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"

interface PromptSettings { prompt: string; defaultPrompt: string; customized: boolean }

async function loadPrompt(): Promise<PromptSettings> {
  const response = await fetch("/api/agent/system-prompt")
  if (!response.ok) throw new Error("Не удалось загрузить системный промпт")
  return response.json()
}

export function AgentSystemPromptCard() {
  const { data, error: loadError, mutate } = useSWR("/api/agent/system-prompt", loadPrompt)
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState<string | null>(null)
  const value = draft ?? data?.prompt ?? ""

  async function update(prompt: string | null) {
    setBusy(true)
    setError(null)
    setNotice("")
    try {
      const response = await fetch("/api/agent/system-prompt", {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? `Ошибка ${response.status}`)
      await mutate(result, { revalidate: false })
      setDraft(null)
      setNotice("Сохранено · применяется со следующего запроса")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Не удалось сохранить промпт")
    } finally {
      setBusy(false)
    }
  }

  return <Card className="gap-3 py-4">
    <CardHeader className="px-4"><CardTitle className="flex items-center text-sm">Системный промпт Coding Agent<HelpTip>Общий текст для проектов без собственного промпта. <code>{"{{PROJECT_DIR}}"}</code> заменяется путём проекта; если убрать маркер, правило папки добавится автоматически. Режим плана добавляется отдельно.</HelpTip></CardTitle></CardHeader>
    <CardContent className="space-y-3 px-4">

      <p className="text-xs text-muted-foreground">{draft !== null ? "Есть несохранённые изменения" : data?.customized ? "Задан свой общий промпт" : "Используется встроенный промпт"}</p>
      <Label htmlFor="agent-system-prompt" className="text-xs">Текущий общий промпт</Label>
      <Textarea id="agent-system-prompt" value={value} onChange={(event) => { setDraft(event.target.value); setNotice("") }} rows={10} maxLength={60_000} disabled={!data || busy} className="font-mono text-xs" />
      {(error || loadError) && <p role="alert" className="text-xs text-destructive">{error ?? String(loadError)}</p>}
      {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={!data || busy || (!data.customized && draft === null)} onClick={() => void update(null)}>Сбросить к встроенному</Button>
        {draft !== null && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setDraft(null)}>Отмена</Button>}
        <Button type="button" size="sm" disabled={!data || busy || draft === null || draft === data.prompt || !value.trim()} onClick={() => void update(value === data?.defaultPrompt ? null : value)}>{busy ? "Сохранение…" : "Сохранить"}</Button>
      </div>
    </CardContent>
  </Card>
}
