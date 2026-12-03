"use client"
import { HelpTip } from "./help-tip"

import { useState } from "react"
import { Globe, Plus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"

interface AllowedOriginsProps {
  origins: string[]
  enforced: boolean
  onChange: (origins: string[]) => Promise<void>
  onEnforcedChange: (enforced: boolean) => Promise<void>
}

// Принимаем: "http://localhost:3000", "localhost:3000", "example.com", "*.example.com"
const ORIGIN_RE = /^(https?:\/\/)?(\*\.)?[a-z0-9.-]+(:\d+)?$/i

export function AllowedOrigins({ origins, enforced, onChange, onEnforcedChange }: AllowedOriginsProps) {
  const [newOrigin, setNewOrigin] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const addOrigin = async () => {
    const trimmed = newOrigin.trim()
    if (!trimmed) return
    if (!ORIGIN_RE.test(trimmed)) {
      setError("Формат: example.com, *.example.com, localhost:3000 или http://host:port")
      return
    }
    if (origins.includes(trimmed)) {
      setError("Сайт уже в списке")
      return
    }
    setError(null)
    setPending(true)
    try {
      await onChange([...origins, trimmed])
      setNewOrigin("")
    } finally {
      setPending(false)
    }
  }

  const removeOrigin = async (origin: string) => {
    setPending(true)
    try {
      await onChange(origins.filter((o) => o !== origin))
    } finally {
      setPending(false)
    }
  }

  const toggleEnforced = async (next: boolean) => {
    setPending(true)
    try {
      await onEnforcedChange(next)
    } finally {
      setPending(false)
    }
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm flex items-center gap-2">
          <Globe className="size-4 text-muted-foreground" />
          Разрешённые сайты
        <HelpTip label="Пояснение к настройке">
          Список передаётся браузерным серверам сетевым фильтром: блокируются и переходы, и подгрузки внутри
          страницы (внешние картинки, шрифты, fetch) — проверено запуском обоих серверов. Изменение списка или
          галочки перезапускает браузерные серверы.
        </HelpTip></CardTitle>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        {/* Снятая галочка — опасное состояние (аудит: «любые сайты»),
            подсветка та же, что у карточки директорий. */}
        <div
          className={`flex items-start justify-between gap-3 rounded-md border px-3 py-2.5 ${enforced ? "" : "border-destructive/40 bg-destructive/5"}`}
        >
          <div className="flex flex-col gap-0.5">
            <label htmlFor="origins-enforced" className="text-xs font-medium">
              Применять список
            </label>
            <p className={`text-xs leading-relaxed ${enforced ? "text-muted-foreground" : "text-destructive"}`}>
              {enforced
                ? "Сайты вне списка блокируются"
                : "Проверка выключена — разрешены любые http(s)-адреса"}
            </p>
          </div>
          <Switch
            id="origins-enforced"
            checked={enforced}
            disabled={pending}
            onCheckedChange={toggleEnforced}
            aria-label="Применять список разрешённых сайтов"
          />
        </div>

        {enforced ? (
          <p className="text-xs text-muted-foreground leading-relaxed">
            Http(s)-адреса вне списка блокируются в браузерных инструментах. Пустой список запрещает все
            http(s)-адреса — сайт начинает работать только после добавления сюда. Локальные {"file://"}-адреса это
            не затрагивает: ими управляет отдельная галочка директорий выше.
          </p>
        ) : (
          <p className="text-xs text-destructive/90 leading-relaxed">
            Галочка снята: браузерные инструменты открывают любой сайт — в том числе могут передать прочитанные
            данные на внешний сервер (эксфильтрация при prompt-инъекции). Список ниже сохранён и снова начнёт
            действовать, когда галочку вернут. Локальные {"file://"}-адреса это не открывает — ими управляет
            отдельная галочка директорий выше.
          </p>
        )}
        

        <ul className="flex flex-col gap-1.5">
          {origins.length === 0 && (
            <li className="text-xs text-muted-foreground">
              {enforced
                ? `Список пуст — все http(s)-адреса запрещены, доступны только file:// в разрешённых директориях`
                : "Список пуст, но проверка выключена — разрешены любые http(s)-адреса"}
            </li>
          )}
          {origins.map((origin) => (
            <li
              key={origin}
              className="flex items-center justify-between gap-2 rounded-md bg-muted/50 px-2.5 py-1.5"
            >
              <span className={`font-mono text-xs break-all ${enforced ? "" : "text-muted-foreground line-through"}`}>
                {origin}
              </span>
              <Button
                variant="ghost"
                size="icon"
                className="size-6 shrink-0 text-muted-foreground"
                disabled={pending}
                onClick={() => removeOrigin(origin)}
                aria-label={`Удалить ${origin}`}
              >
                <X className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>

        <div className="flex items-center gap-2">
          <Input
            value={newOrigin}
            onChange={(e) => {
              setNewOrigin(e.target.value)
              setError(null)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                void addOrigin()
              }
            }}
            placeholder="localhost:3000 или *.example.com"
            className="h-8 font-mono text-xs"
            aria-label="Новый разрешённый сайт"
          />
          <Button size="sm" className="h-8 shrink-0" disabled={pending || !newOrigin.trim()} onClick={addOrigin}>
            <Plus className="size-3.5" />
            Добавить
          </Button>
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </CardContent>
    </Card>
  )
}
