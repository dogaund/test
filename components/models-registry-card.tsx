"use client"

import { useState } from "react"
import useSWR from "swr"
import { Globe, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { cn } from "@/lib/utils"

/**
 * Плитка «Реестр моделей (models.dev)» в настройках: показывает состояние
 * снимка метаданных моделей (контекст, выход, vision, reasoning) и обновляет
 * его по кнопке. Источник — открытая база models.dev (её ведут создатели SST,
 * ей пользуется opencode; покрывает она и каталог OpenRouter).
 */
interface RegistryInfo {
  providers: number
  models: number
  source: "bundled" | "persisted"
  updatedAt: string | null
}

interface RefreshResponse extends RegistryInfo {
  ok?: boolean
  fetchedProviders?: number
  fetchedModels?: number
  sizeKb?: number
  error?: string
}

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `HTTP ${res.status}`)
  }
  return res.json() as Promise<RegistryInfo>
}

export function ModelsRegistryCard() {
  const { data, mutate } = useSWR<RegistryInfo>("/api/models-registry", fetcher)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null)

  const refresh = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch("/api/models-registry", { method: "POST" })
      const body = (await res.json().catch(() => null)) as RefreshResponse | null
      if (!res.ok || !body?.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
      setMessage({
        kind: "ok",
        text: `Снимок обновлён: провайдеров ${body.fetchedProviders}, моделей ${body.fetchedModels} (${body.sizeKb} КБ)`,
      })
      await mutate()
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  const snapshotLine = !data
    ? "Состояние снимка…"
    : data.source === "persisted" && data.updatedAt
      ? `снимок обновлён ${new Date(data.updatedAt).toLocaleString("ru-RU")}`
      : "снимок вшит в сборку — обновите кнопкой ниже"

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm flex items-center gap-2">
          <Globe className="size-4 text-muted-foreground" aria-hidden="true" />
          Реестр моделей (models.dev)
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground leading-relaxed">
          Метаданные моделей (контекст, выход, vision, reasoning) для «Обнаружить модели» берутся из открытой базы{" "}
          <span className="font-mono">models.dev</span> — её ведут создатели SST, покрывает она и каталог OpenRouter.
          Свежий снимок сохраняется в <span className="font-mono">.mcp-hub/models-registry.json</span>, перекрывает
          вшитый в сборку и действует сразу — без перезапуска сервера. Ручные оверрайды остаются поверх.
        </p>

        <p className="text-xs leading-relaxed">
          {data ? (
            <>
              Провайдеров: <span className="font-mono">{data.providers}</span> · Моделей:{" "}
              <span className="font-mono">{data.models}</span> · {snapshotLine}
            </>
          ) : (
            snapshotLine
          )}
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 text-xs bg-transparent"
            disabled={busy}
            onClick={refresh}
          >
            <RefreshCw className={cn("size-3.5", busy && "animate-spin")} aria-hidden="true" />
            Обновить снимок
          </Button>
        </div>

        {message && (
          <p
            role="status"
            className={`text-xs leading-relaxed ${message.kind === "ok" ? "text-muted-foreground" : "text-destructive"}`}
          >
            {message.text}
          </p>
        )}
      </CardContent>
    </Card>
  )
}
