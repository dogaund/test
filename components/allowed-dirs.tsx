"use client"
import { HelpTip } from "./help-tip"

import { useState } from "react"
import { FolderLock, FolderSearch, Plus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { DirectoryPicker } from "@/components/directory-picker"

interface AllowedDirsProps {
  directories: string[]
  enforced: boolean
  onChange: (dirs: string[]) => Promise<void>
  onEnforcedChange: (enforced: boolean) => Promise<void>
}

export function AllowedDirs({ directories, enforced, onChange, onEnforcedChange }: AllowedDirsProps) {
  const [newDir, setNewDir] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)

  const addDir = async () => {
    const trimmed = newDir.trim()
    if (!trimmed) return
    if (!/^([a-zA-Z]:[\\/]|\/)/.test(trimmed)) {
      setError("Путь должен быть абсолютным (например /home/user или C:\\projects)")
      return
    }
    if (directories.includes(trimmed)) {
      setError("Директория уже в списке")
      return
    }
    setError(null)
    setPending(true)
    try {
      await onChange([...directories, trimmed])
      setNewDir("")
    } finally {
      setPending(false)
    }
  }

  const removeDir = async (dir: string) => {
    setPending(true)
    try {
      await onChange(directories.filter((d) => d !== dir))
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
          <FolderLock className="size-4 text-muted-foreground" />
          Разрешённые директории<HelpTip>
            Вызовы инструментов с путями вне списка блокируются. То же ограничение действует на локальные{" "}
            {"file://"}-адреса в браузерах: открыть можно только файл из этих директорий.
          </HelpTip>
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        {/* Снятая галочка — опасное состояние (аудит: «весь диск»), рамка и
            текст становятся красными, чтобы состояние было видно с беглого
            взгляда, а не только из описания. */}
        <div
          className={`flex items-start justify-between gap-3 rounded-md border px-3 py-2.5 ${enforced ? "" : "border-destructive/40 bg-destructive/5"}`}
        >
          <div className="flex flex-col gap-0.5">
            <label htmlFor="dirs-enforced" className="text-xs font-medium">
              Применять список
            </label>
            <p className={`text-xs leading-relaxed ${enforced ? "text-muted-foreground" : "text-destructive"}`}>
              {enforced ? "Пути вне списка блокируются" : "Проверка выключена — доступны все диски"}
            </p>
          </div>
          <Switch
            id="dirs-enforced"
            checked={enforced}
            disabled={pending}
            onCheckedChange={toggleEnforced}
            aria-label="Применять список разрешённых директорий"
          />
        </div>

        {enforced ? (
          null
        ) : (
          <p className="text-xs text-destructive/90 leading-relaxed">
            Галочка снята: инструменты работают с любым путём на всех дисках — включая документы, ключи и
            профили браузера, — а браузеры открывают любой {"file://"}-адрес. Список ниже сохранён и снова
            начнёт действовать, когда галочку вернут.
          </p>
        )}
        <p className="text-xs text-muted-foreground leading-relaxed">
          Список передаётся серверам при запуске ({"{{ALLOWED_DIRS}}"}), поэтому его изменение перезапускает их.
        </p>

        <ul className="flex flex-col gap-1.5">
          {directories.length === 0 && (
            <li className="text-xs text-muted-foreground">
              Список пуст — добавьте директорию или снимите галочку, чтобы разрешить все диски
            </li>
          )}
          {directories.map((dir) => (
            <li
              key={dir}
              className="flex items-center justify-between gap-2 rounded-md bg-muted/50 px-2.5 py-1.5"
            >
              <span className="font-mono text-xs break-all">{dir}</span>
              <Button
                variant="ghost"
                size="icon"
                className="size-6 shrink-0 text-muted-foreground"
                disabled={pending}
                onClick={() => removeDir(dir)}
                aria-label={`Удалить ${dir}`}
              >
                <X className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>

        <div className="flex items-center gap-2">
          <Input
            value={newDir}
            onChange={(e) => {
              setNewDir(e.target.value)
              setError(null)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                void addDir()
              }
            }}
            placeholder="/absolute/path"
            className="h-8 font-mono text-xs"
            aria-label="Новая разрешённая директория"
          />
          <Button
            variant="outline"
            size="sm"
            className="h-8 shrink-0"
            disabled={pending}
            onClick={() => setPickerOpen(true)}
          >
            <FolderSearch className="size-3.5" />
            Обзор
          </Button>
          <Button size="sm" className="h-8 shrink-0" disabled={pending || !newDir.trim()} onClick={addDir}>
            <Plus className="size-3.5" />
            Добавить
          </Button>
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}

        <DirectoryPicker
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          onSelect={(p) => {
            setNewDir(p)
            setError(null)
          }}
        />
      </CardContent>
    </Card>
  )
}
