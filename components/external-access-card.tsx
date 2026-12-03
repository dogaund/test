"use client"
import { HelpTip } from "./help-tip"

import { useState } from "react"
import useSWR from "swr"
import { Check, Copy, KeyRound, Plus, Square, Trash2, Users } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Switch } from "@/components/ui/switch"
import type { ExternalAccessProfile, ExternalTokenConfig } from "@/lib/mcp-hub/types"
import type { ExternalSessionSummary } from "@/lib/mcp-hub/external/sessions"
import type { PendingApproval } from "@/lib/mcp-hub/external/approvals"

/**
 * ARCH7 §2.3 (этап 7.4): токены внешних клиентов с профилями доступа и
 * список «Внешние сессии» (журнал вызовов, остановка сессии, очередь
 * одобрения вызовов токенов guarded).
 */
const fetcher = (url: string) => fetch(url).then((r) => r.json())

const PROFILE_TITLE: Record<ExternalAccessProfile, string> = {
  trusted: "trusted — клиент подтверждает сам",
  guarded: "guarded — подтверждение в хабе",
  "read-only": "read-only — только чтение",
}

const OUTCOME_TITLE: Record<string, string> = {
  ok: "готово", error: "ошибка инструмента", denied: "отказ", thrown: "сбой", cancelled: "отменено",
  repeat: "повтор без изменений", "input-required": "нужен ввод (MRTR)", task: "задача",
}

const splitList = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean)

function TokenRow({ token, onChange }: { token: ExternalTokenConfig; onChange: () => void }) {
  const [copied, setCopied] = useState(false)
  const patch = async (body: Record<string, unknown>) => {
    await fetch("/api/external/tokens", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: token.id, ...body }) })
    onChange()
  }
  const remove = async () => {
    await fetch(`/api/external/tokens?id=${encodeURIComponent(token.id)}`, { method: "DELETE" })
    onChange()
  }
  const copy = async () => {
    await navigator.clipboard.writeText(token.token)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border p-2">
      <div className="flex items-center gap-2">
        <KeyRound className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
        <span className="text-xs font-medium truncate flex-1">{token.label}</span>
        <Button variant="ghost" size="icon" className="size-7 text-muted-foreground" onClick={copy} aria-label="Скопировать токен">
          {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
        </Button>
        {token.id !== "legacy" && (
          <Button variant="ghost" size="icon" className="size-7 text-muted-foreground" onClick={() => void remove()} aria-label="Удалить токен">
            <Trash2 className="size-3.5" />
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <select
          className="rounded-md border border-border bg-background px-1.5 py-1"
          value={token.profile}
          onChange={(event) => void patch({ profile: event.target.value })}
          aria-label="Профиль доступа"
        >
          {(Object.keys(PROFILE_TITLE) as ExternalAccessProfile[]).map((profile) => (
            <option key={profile} value={profile}>{PROFILE_TITLE[profile]}</option>
          ))}
        </select>
        <label className="flex items-center gap-1.5">
          <Switch
            checked={token.profile !== "trusted" && token.economy === true}
            disabled={token.profile === "trusted"}
            onCheckedChange={(checked) => void patch({ economy: checked })}
          />
          экономия по контексту клиента
        </label>
      </div>
      <div className="grid grid-cols-2 gap-2 text-[11px]">
        <input
          className="rounded-md border border-border bg-background px-1.5 py-1"
          placeholder="проекты (id через запятую), пусто — все"
          defaultValue={(token.projects ?? []).join(", ")}
          onBlur={(event) => void patch({ projects: splitList(event.target.value) })}
        />
        <input
          className="rounded-md border border-border bg-background px-1.5 py-1"
          placeholder="серверы через запятую, пусто — все"
          defaultValue={(token.servers ?? []).join(", ")}
          onBlur={(event) => void patch({ servers: splitList(event.target.value) })}
        />
      </div>
    </div>
  )
}

function SessionRow({ session, onChange }: { session: ExternalSessionSummary; onChange: () => void }) {
  const act = async (action: "stop" | "forget") => {
    await fetch("/api/external/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, key: session.key }) })
    onChange()
  }
  const calls = session.calls.slice(-6).reverse()
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border p-2 text-[11px]">
      <div className="flex items-center gap-2">
        <span className="font-medium truncate flex-1">
          {session.tokenLabel} · {session.access}{session.projectId ? ` · проект ${session.projectId}` : ""}
        </span>
        <span className="text-muted-foreground">{session.revoked ? "остановлена" : session.inFlight ? `в работе: ${session.inFlight}` : "ожидает"}</span>
        {!session.revoked && (
          <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => void act("stop")}>
            <Square className="size-3 mr-1" aria-hidden="true" />Остановить
          </Button>
        )}
        <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => void act("forget")}>Убрать</Button>
      </div>
      <div className="text-muted-foreground truncate">ключ: {session.source === "header" ? "Mcp-Session-Id" : session.source === "meta" ? "_meta mcp-hub/session" : "токен + проект"}</div>
      {calls.map((call) => (
        <div key={call.id} className="flex items-center gap-2 font-mono">
          <span className="truncate flex-1">{call.name}</span>
          {call.progress && call.outcome === undefined && (
            <span>{call.progress.total ? `${Math.round((call.progress.progress / call.progress.total) * 100)}%` : call.progress.progress}</span>
          )}
          <span className="text-muted-foreground">{call.outcome ? OUTCOME_TITLE[call.outcome] ?? call.outcome : "…"}</span>
          {call.finishedAt !== undefined && <span className="text-muted-foreground">{call.finishedAt - call.startedAt} мс</span>}
        </div>
      ))}
    </div>
  )
}

export function ExternalAccessCard() {
  const tokens = useSWR<{ enabled: boolean; tokens: ExternalTokenConfig[] }>("/api/external/tokens", fetcher)
  const live = useSWR<{ sessions: ExternalSessionSummary[]; approvals: PendingApproval[] }>("/api/external/sessions", fetcher, { refreshInterval: 2000 })

  const addToken = async () => {
    await fetch("/api/external/tokens", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "Внешний агент", profile: "guarded" }) })
    await tokens.mutate()
  }
  const decide = async (id: string, decision: "approve" | "deny") => {
    await fetch("/api/external/approvals", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, decision }) })
    await live.mutate()
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm flex items-center gap-2">
          <Users className="size-4 text-muted-foreground" />
          Внешние клиенты
          <HelpTip label="Пояснение к настройке">
            У каждого токена свой профиль доступа. trusted — клиент со своим подтверждением человеком: хаб не
            спрашивает и отдаёт результаты целиком. guarded — правила ask подтверждаются здесь (или через MRTR у
            клиентов 2026-07-28), без ответа за 120 с — отказ. read-only — только инструменты чтения. Жёсткий запрет и
            правила deny действуют при любом профиле.
          </HelpTip>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        <div className="flex flex-col gap-2">
          {(tokens.data?.tokens ?? []).map((token) => (
            <TokenRow key={token.id} token={token} onChange={() => void tokens.mutate()} />
          ))}
          {!tokens.data?.enabled && (
            <p className="text-[11px] text-muted-foreground">Авторизация выключена: эндпоинт доступен локально без токена (профиль trusted).</p>
          )}
          <Button variant="outline" size="sm" className="self-start h-7 text-xs" onClick={() => void addToken()}>
            <Plus className="size-3.5 mr-1" aria-hidden="true" />Добавить токен (guarded)
          </Button>
        </div>

        {(live.data?.approvals ?? []).length > 0 && (
          <div className="flex flex-col gap-1.5 border-t border-border pt-2">
            <span className="text-xs font-medium">Ждут подтверждения</span>
            {(live.data?.approvals ?? []).map((approval) => (
              <div key={approval.id} className="flex flex-col gap-1 rounded-md border border-warning p-2 text-[11px]">
                <span className="font-mono truncate">{approval.name} — правило «{approval.rule}»</span>
                <span className="text-muted-foreground truncate">{approval.tokenLabel}: {approval.argsPreview}</span>
                <div className="flex gap-2">
                  <Button size="sm" className="h-6 px-2 text-[11px]" onClick={() => void decide(approval.id, "approve")}>Разрешить</Button>
                  <Button variant="outline" size="sm" className="h-6 px-2 text-[11px]" onClick={() => void decide(approval.id, "deny")}>Отклонить</Button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-col gap-1.5 border-t border-border pt-2">
          <span className="text-xs font-medium">Внешние сессии</span>
          {(live.data?.sessions ?? []).length === 0 && <span className="text-[11px] text-muted-foreground">Пока нет вызовов через /api/mcp.</span>}
          {(live.data?.sessions ?? []).map((session) => (
            <SessionRow key={session.key} session={session} onChange={() => void live.mutate()} />
          ))}
        </div>
      </CardContent>
    </Card>
  )
}
