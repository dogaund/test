"use client"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
interface Chunk { text: string; offset: number; total: number; nextOffset: number | null }
/** Mounts only while expanded; closing drops the content and cancels its fetch. */
export function ToolDetail({ url }: { url: string }) {
  const [offset, setOffset] = useState(0), [chunk, setChunk] = useState<Chunk | null>(null), [error, setError] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    void fetch(`${url}&offset=${offset}`, { signal: controller.signal }).then(async (response) => {
      const data = await response.json()
      if (!response.ok) throw new Error(data.error ?? "Не удалось прочитать результат")
      if (!controller.signal.aborted) { setChunk(data); setError("") }
    }).catch((cause) => { if (!controller.signal.aborted) setError(String(cause.message ?? cause)) })
    return () => controller.abort()
  }, [url, offset])
  return <div className="space-y-2 border-t border-border/60 p-2">
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {!chunk && !error && <p className="text-xs text-muted-foreground">Загрузка…</p>}
    {chunk && <>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap text-xs">{chunk.text}</pre>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Button size="sm" variant="ghost" disabled={chunk.offset === 0} onClick={() => setOffset(Math.max(0, chunk.offset - 20_000))}>Назад</Button>
        <span>{chunk.offset + 1}–{chunk.offset + chunk.text.length} / {chunk.total}</span>
        <Button size="sm" variant="ghost" disabled={chunk.nextOffset === null} onClick={() => setOffset(chunk.nextOffset!)}>Далее</Button>
      </div>
    </>}
  </div>
}
