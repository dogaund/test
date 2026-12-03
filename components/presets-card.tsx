"use client"

import { useState } from "react"
import useSWR from "swr"
import { Check, Loader2, Plus, SlidersHorizontal, Trash2, TriangleAlert } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"

interface PresetServerRuleMeta {
  name: string
  enabled: boolean
  tools: "all" | "recommended" | string[]
  /** Сервера из правила больше нет в конфиге (ТЗ п.1.2a: пресет не ломается, правило подсвечивается). */
  missing: boolean
}

interface PresetMeta {
  id: string
  name: string
  description: string
  source: "factory" | "user"
  servers: PresetServerRuleMeta[]
}

export interface PresetsCardProps {
  activePreset: string | null
  onApplyPreset: (id: string) => Promise<void>
}

const fetcher = (url: string) => fetch(url).then((r) => r.json())

/**
 * Карточка выбора пресета оптимизаций. Пресет разом настраивает режимы
 * серверов и инструментов, поэтому живёт во вкладке «Серверы».
 *
 * Пользовательские пресеты (ТЗ этап 3): «Сохранить текущее как пресет»
 * снимает точный слепок состояния (enabled-флаги + точные списки включённых
 * инструментов) в .mcp-hub/user-presets.json. Заводские пресеты read-only.
 */
export function PresetsCard({ activePreset, onApplyPreset }: PresetsCardProps) {
  const { data, mutate } = useSWR<{ active: string | null; presets: PresetMeta[] }>("/api/presets", fetcher)
  const [applying, setApplying] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [nameDraft, setNameDraft] = useState("")
  const [showSaveForm, setShowSaveForm] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const apply = async (id: string) => {
    setApplying(id)
    try {
      await onApplyPreset(id)
    } finally {
      setApplying(null)
    }
  }

  const saveCurrent = async () => {
    const name = nameDraft.trim()
    if (name === "") return
    setSaving(true)
    setError(null)
    try {
      const res = await fetch("/api/presets/user", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // fromCurrent: слепок текущего состояния снимает бэкенд из рантайма хаба.
        body: JSON.stringify({ fromCurrent: true, name }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setError(body?.error ?? `Ошибка API: ${res.status}`)
        return
      }
      setNameDraft("")
      setShowSaveForm(false)
      await mutate()
    } finally {
      setSaving(false)
    }
  }

  const deletePreset = async (id: string, name: string) => {
    if (!window.confirm(`Удалить пресет «${name}»?`)) return
    setError(null)
    const res = await fetch("/api/presets/user", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => null)
      setError(body?.error ?? `Ошибка API: ${res.status}`)
      return
    }
    await mutate()
  }

  const activeMeta = data?.presets.find((p) => p.id === activePreset)
  // Дрейф активного пресета: правила ссылаются на серверы, которых больше нет.
  const missingInActive = activeMeta?.servers.filter((s) => s.missing) ?? []

  return (
    <Card className="py-3">
      <CardContent className="px-4 flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground mr-1">
            <SlidersHorizontal className="size-3.5" aria-hidden="true" />
            Пресеты:
          </span>
          {(data?.presets ?? []).map((preset) => {
            const isActive = activePreset === preset.id
            const hasMissing = preset.servers.some((s) => s.missing)
            return (
              <span key={preset.id} className="flex items-center">
                <Button
                  variant={isActive ? "default" : "outline"}
                  size="sm"
                  className={cn(
                    "h-7 px-2.5 text-xs",
                    !isActive && "bg-transparent",
                    preset.source === "user" && "rounded-r-none",
                  )}
                  disabled={applying !== null}
                  onClick={() => void apply(preset.id)}
                  title={
                    preset.description +
                    (hasMissing
                      ? `\n\nВнимание: серверов больше нет в конфиге — ${preset.servers
                          .filter((s) => s.missing)
                          .map((s) => s.name)
                          .join(", ")}. Их правила будут пропущены.`
                      : "")
                  }
                >
                  {applying === preset.id ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : isActive ? (
                    <Check className="size-3" />
                  ) : null}
                  {preset.name}
                  {hasMissing && <TriangleAlert className="size-3 text-warning" aria-label="Пресет ссылается на удалённые серверы" />}
                </Button>
                {preset.source === "user" && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 rounded-l-none border-l-0 px-1.5 bg-transparent text-muted-foreground hover:text-destructive"
                    disabled={applying !== null}
                    onClick={() => void deletePreset(preset.id, preset.name)}
                    aria-label={`Удалить пресет ${preset.name}`}
                    title="Удалить пользовательский пресет (настройки серверов не изменятся)"
                  >
                    <Trash2 className="size-3" />
                  </Button>
                )}
              </span>
            )
          })}
          {/* «Сохранить текущее как пресет» (ТЗ п.1.2a): слепок галочек в user-preset. */}
          {showSaveForm ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                void saveCurrent()
              }}
            >
              <Input
                autoFocus
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder="Название пресета"
                className="h-7 w-44 text-xs"
                maxLength={64}
                aria-label="Название нового пресета"
              />
              <Button type="submit" size="sm" className="h-7 px-2 text-xs" disabled={saving || nameDraft.trim() === ""}>
                {saving ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
                Сохранить
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground"
                onClick={() => {
                  setShowSaveForm(false)
                  setError(null)
                }}
              >
                Отмена
              </Button>
            </form>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground"
              onClick={() => setShowSaveForm(true)}
              title="Снять слепок текущего состояния (какие серверы включены и какие инструменты отмечены) и сохранить его как свой пресет"
            >
              <Plus className="size-3" aria-hidden="true" />
              Сохранить текущее как пресет
            </Button>
          )}
          {activePreset === "custom" && (
            <span className="text-[11px] text-muted-foreground">(изменено вручную)</span>
          )}
        </div>
        {error && (
          <p className="text-[11px] text-destructive leading-snug" role="alert">
            {error}
          </p>
        )}
        {activePreset && activePreset !== "custom" && activeMeta && (
          <p className="text-[11px] text-muted-foreground leading-snug">{activeMeta.description}</p>
        )}
        {missingInActive.length > 0 && (
          <p className="text-[11px] text-warning leading-snug" role="status">
            <TriangleAlert className="mr-1 inline size-3 align-[-2px]" aria-hidden="true" />
            Пресет ссылается на удалённые серверы: {missingInActive.map((s) => s.name).join(", ")} — их правила
            пропущены.
          </p>
        )}
      </CardContent>
    </Card>
  )
}
