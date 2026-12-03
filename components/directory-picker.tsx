"use client"

import { useState } from "react"
import useSWR from "swr"
import { ArrowUp, Folder, FolderOpen, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"

interface DirectoryPickerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (path: string) => void
}

interface BrowseResult {
  current: string | null
  parent: string | null
  entries: string[]
}

const browseFetcher = async (url: string): Promise<BrowseResult> => {
  const res = await fetch(url)
  const json = (await res.json()) as BrowseResult & { error?: string }
  if (!res.ok) throw new Error(json.error ?? "Ошибка")
  return json
}

export function DirectoryPicker({ open, onOpenChange, onSelect }: DirectoryPickerProps) {
  // null = корневой уровень (список дисков / "/"), строка = конкретная папка.
  const [dir, setDir] = useState<string | null>(null)

  const {
    data,
    error,
    isLoading,
    isValidating,
  } = useSWR<BrowseResult>(
    open ? (dir ? `/api/browse?path=${encodeURIComponent(dir)}` : "/api/browse") : null,
    browseFetcher,
    { revalidateOnFocus: false },
  )

  const loading = isLoading || isValidating

  const enter = (name: string) => {
    if (!data) return
    if (data.current === null) {
      // Root level: name is a whole drive (e.g. "C:\") or "/"
      setDir(name)
    } else {
      const needsSep = !data.current.endsWith("\\") && !data.current.endsWith("/")
      const sep = needsSep ? (data.current.includes("\\") ? "\\" : "/") : ""
      setDir(data.current + sep + name)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm">Выбор директории</DialogTitle>
        </DialogHeader>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon"
            className="size-7 shrink-0"
            disabled={loading || !data || data.current === null}
            onClick={() => setDir(data?.parent ?? null)}
            aria-label="На уровень вверх"
          >
            <ArrowUp className="size-3.5" />
          </Button>
          <span className="font-mono text-xs text-muted-foreground break-all">
            {data?.current ?? "Компьютер"}
          </span>
          {loading && <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />}
        </div>

        <ScrollArea className="h-64 rounded-md border">
          <ul className="p-1">
            {error && (
              <li className="px-2 py-1.5 text-xs text-destructive">
                {error instanceof Error ? error.message : "Ошибка загрузки"}
              </li>
            )}
            {!error && data && data.entries.length === 0 && (
              <li className="px-2 py-1.5 text-xs text-muted-foreground">Нет вложенных папок</li>
            )}
            {!error &&
              data?.entries.map((name) => (
                <li key={name}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted disabled:opacity-50"
                    disabled={loading}
                    onClick={() => enter(name)}
                  >
                    <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="font-mono break-all">{name}</span>
                  </button>
                </li>
              ))}
          </ul>
        </ScrollArea>

        <DialogFooter>
          <Button
            size="sm"
            disabled={!data?.current || loading}
            onClick={() => {
              if (data?.current) {
                onSelect(data.current)
                onOpenChange(false)
              }
            }}
          >
            <FolderOpen className="size-3.5" />
            Выбрать эту папку
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
