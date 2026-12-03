"use client"

import { useState } from "react"
import useSWR from "swr"
import { Check, Cloud, Copy, Globe, Loader2, ShieldAlert } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import type { TunnelState } from "@/lib/mcp-hub/tunnel"
import type { HubConfig } from "@/lib/mcp-hub/types"

const fetcher = (url: string) => fetch(url).then((r) => r.json())

const STATUS_LABEL: Record<TunnelState["status"], string> = {
  stopped: "выключен",
  starting: "запускается…",
  running: "работает",
  error: "ошибка",
}

export function TunnelCard({ onRequireAuth }: { onRequireAuth?: () => void }) {
  const [pending, setPending] = useState(false)
  const [copied, setCopied] = useState(false)

  const { data: state, mutate } = useSWR<TunnelState>("/api/tunnel", fetcher, {
    // Пока туннель поднимается — опрашиваем чаще, чтобы поймать выданный адрес
    refreshInterval: (latest) => (latest?.status === "starting" ? 1500 : 10000),
  })

  // Тот же ключ, что и в HubEndpointCard — SWR дедуплицирует запрос.
  const { data: config } = useSWR<HubConfig>("/api/config", fetcher)
  const authEnabled = config?.auth?.enabled === true

  const status = state?.status ?? "stopped"
  const enabled = status === "running" || status === "starting"
  // Туннель нельзя включать, пока не задан Bearer-токен: публиковать хаб в
  // интернете без авторизации небезопасно.
  const locked = !authEnabled

  const toggle = async (next: boolean) => {
    setPending(true)
    try {
      const res = await fetch("/api/tunnel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      })
      if (res.ok) {
        const nextState = (await res.json()) as TunnelState
        await mutate(nextState, { revalidate: false })
      }
    } finally {
      setPending(false)
    }
  }

  const copyUrl = async () => {
    if (!state?.url) return
    await navigator.clipboard.writeText(`${state.url}/api/mcp`)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm flex items-center gap-2">
          <Cloud className="size-4 text-muted-foreground" aria-hidden="true" />
          Cloudflare Tunnel
          <Badge
            variant="outline"
            className={cn(
              "ml-auto text-[10px] font-normal",
              status === "running" && "border-success/50 text-success",
              status === "starting" && "border-warning/50 text-warning",
              status === "error" && "border-destructive/50 text-destructive",
              status === "stopped" && "text-muted-foreground",
            )}
          >
            {STATUS_LABEL[status]}
          </Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground leading-relaxed">
          Публикует хаб в интернете через{" "}
          <code className="font-mono text-foreground">cloudflared tunnel --protocol http2</code>. Порт определяется
          автоматически{state?.port ? ` (сейчас: ${state.port})` : ""}.
        </p>

        {/* Когда туннель заблокирован (нет Bearer-токена), клик по строке не
            переключает Switch, а подсвечивает чекбокс токена в соседней карточке. */}
        <div
          className={cn("flex items-center justify-between gap-2", locked && "cursor-pointer")}
          onClick={locked ? () => onRequireAuth?.() : undefined}
          role={locked ? "button" : undefined}
          tabIndex={locked ? 0 : undefined}
          onKeyDown={
            locked
              ? (e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault()
                    onRequireAuth?.()
                  }
                }
              : undefined
          }
          aria-label={locked ? "Сначала включите Bearer-токен, чтобы запустить туннель" : undefined}
        >
          <Label
            htmlFor="tunnel-switch"
            className={cn("flex items-center gap-2 text-xs", locked ? "cursor-pointer" : "cursor-pointer")}
          >
            <Globe className="size-4 text-muted-foreground" aria-hidden="true" />
            Запустить туннель
          </Label>
          <div className="flex items-center gap-2">
            {(pending || status === "starting") && (
              <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
            )}
            <Switch
              id="tunnel-switch"
              checked={enabled}
              disabled={locked || pending || !state}
              onCheckedChange={(checked) => void toggle(checked)}
            />
          </div>
        </div>

        {locked && (
          <button
            type="button"
            onClick={() => onRequireAuth?.()}
            className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-left text-[11px] text-warning leading-relaxed transition-colors hover:bg-warning/15"
          >
            <ShieldAlert className="size-3.5 shrink-0 mt-px" aria-hidden="true" />
            <span>
              Туннель недоступен, пока не включён Bearer-токен. Нажмите, чтобы перейти к настройке авторизации.
            </span>
          </button>
        )}

        {status === "running" && state?.url && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <code className="flex-1 rounded-md bg-muted/50 px-2.5 py-1.5 font-mono text-[11px] truncate text-success">
                {state.url}
              </code>
              <Button
                variant="ghost"
                size="icon"
                className="size-7 text-muted-foreground shrink-0"
                onClick={copyUrl}
                aria-label="Скопировать публичный адрес MCP-эндпоинта"
              >
                {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              MCP-эндпоинт снаружи: <code className="font-mono">{state.url}/api/mcp</code>. Кнопка копирует полный
              адрес. Рекомендуется включить Bearer-токен.
            </p>
          </div>
        )}

        {status === "starting" && (
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            Ожидание адреса от Cloudflare — обычно занимает несколько секунд…
          </p>
        )}

        {status === "error" && state?.error && (
          <p className="text-[11px] text-destructive leading-relaxed" role="alert">
            {state.error}
          </p>
        )}
      </CardContent>
    </Card>
  )
}
