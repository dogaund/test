"use client"
import { HelpTip } from "./help-tip"

import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import useSWR from "swr"
import { Check, Copy, Link2, Loader2, RotateCw, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import type { HubConfig } from "@/lib/mcp-hub/types"

const fetcher = (url: string) => fetch(url).then((r) => r.json())

// window.location.origin не меняется в течение жизни страницы — подписка не нужна.
const subscribeNoop = () => () => {}

export function HubEndpointCard({ authHighlightTick = 0 }: { authHighlightTick?: number }) {
  const [copied, setCopied] = useState(false)
  const [tokenCopied, setTokenCopied] = useState(false)
  const [authPending, setAuthPending] = useState(false)
  const [highlighted, setHighlighted] = useState(false)
  const [prevHighlightTick, setPrevHighlightTick] = useState(authHighlightTick)
  const authRowRef = useRef<HTMLDivElement>(null)

  const { data: config, mutate } = useSWR<HubConfig>("/api/config", fetcher)
  const authEnabled = config?.auth?.enabled === true
  const token = config?.auth?.token ?? null

  // Гидратационно-безопасный origin: на сервере пустая строка, на клиенте
  // актуальное значение без setState в эффекте.
  const origin = useSyncExternalStore(
    subscribeNoop,
    () => window.location.origin,
    () => "",
  )

  // Подсветка чекбокса Bearer-токена по запросу из TunnelCard (клик по
  // заблокированному туннелю). Изменение tick фиксируется во время рендера
  // (паттерн «adjust state when props change»), а не в эффекте.
  if (authHighlightTick !== prevHighlightTick) {
    setPrevHighlightTick(authHighlightTick)
    if (authHighlightTick !== 0) setHighlighted(true)
  }

  useEffect(() => {
    if (!highlighted) return
    authRowRef.current?.scrollIntoView({ behavior: "smooth", block: "center" })
    const timer = setTimeout(() => setHighlighted(false), 2200)
    return () => clearTimeout(timer)
  }, [highlighted])

  const endpoint = `${origin}/api/mcp`

  const snippet = JSON.stringify(
    {
      mcpServers: {
        "mcp-hub": {
          url: endpoint,
          ...(authEnabled && token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        },
      },
    },
    null,
    2,
  )

  const copy = async () => {
    await navigator.clipboard.writeText(snippet)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const copyToken = async () => {
    if (!token) return
    await navigator.clipboard.writeText(token)
    setTokenCopied(true)
    setTimeout(() => setTokenCopied(false), 2000)
  }

  const updateAuth = async (enabled: boolean, regenerateToken = false) => {
    setAuthPending(true)
    try {
      const res = await fetch("/api/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auth: { enabled, regenerateToken } }),
      })
      if (res.ok) {
        const next = (await res.json()) as HubConfig
        await mutate(next, { revalidate: false })
      }
    } finally {
      setAuthPending(false)
    }
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm flex items-center gap-2">
          <Link2 className="size-4 text-muted-foreground" />
          Подключение клиента
        <HelpTip label="Пояснение к настройке">
          Единый MCP-эндпоинт (Streamable HTTP). Инструменты всех серверов доступны с префиксом{" "}
          <code className="font-mono text-foreground">server__tool</code>.
        </HelpTip></CardTitle>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        
        <div className="relative">
          <pre className="rounded-md bg-muted/50 p-3 font-mono text-xs overflow-x-auto leading-relaxed">
            {snippet}
          </pre>
          <Button
            variant="ghost"
            size="icon"
            className="absolute top-1.5 right-1.5 size-7 text-muted-foreground"
            onClick={copy}
            aria-label="Скопировать конфигурацию"
          >
            {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
          </Button>
        </div>

        <div className="flex flex-col gap-2 pt-1 border-t border-border">
          <div
            ref={authRowRef}
            className={cn(
              "flex items-center justify-between gap-2 pt-2 rounded-md transition-all duration-300",
              highlighted && "ring-2 ring-warning bg-warning/10 px-2 -mx-2 py-2 animate-pulse",
            )}
          >
            <Label htmlFor="auth-switch" className="flex items-center gap-2 text-xs cursor-pointer">
              <ShieldCheck
                className={cn("size-4 text-muted-foreground", highlighted && "text-warning")}
                aria-hidden="true"
              />
              Требовать Bearer-токен
            </Label>
            <div className="flex items-center gap-2">
              {authPending && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />}
              <Switch
                id="auth-switch"
                checked={authEnabled}
                disabled={authPending || !config}
                onCheckedChange={(checked) => void updateAuth(checked)}
              />
            </div>
          </div>

          {authEnabled && token && (
            <div className="flex items-center gap-1.5">
              <code className="flex-1 rounded-md bg-muted/50 px-2.5 py-1.5 font-mono text-[10px] truncate">
                {token}
              </code>
              <Button
                variant="ghost"
                size="icon"
                className="size-7 text-muted-foreground shrink-0"
                onClick={copyToken}
                aria-label="Скопировать токен"
              >
                {tokenCopied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="size-7 text-muted-foreground shrink-0"
                disabled={authPending}
                onClick={() => void updateAuth(true, true)}
                aria-label="Перегенерировать токен"
              >
                <RotateCw className="size-3.5" />
              </Button>
            </div>
          )}

          <p className="text-[11px] text-muted-foreground leading-relaxed">
            {authEnabled
              ? "Запросы к /api/mcp без корректного заголовка Authorization отклоняются с кодом 401."
              : "Авторизация выключена: эндпоинт доступен без токена."}
          </p>
        </div>
      </CardContent>
    </Card>
  )
}
