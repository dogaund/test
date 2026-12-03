"use client"
import useSWR from "swr"
import type { HubSnapshot } from "@/lib/mcp-hub/types"
import { HelpTip } from "./help-tip"

const mb = (bytes: number) => Math.round(bytes / 1048576).toLocaleString("ru-RU")
export function MemoryOverview({ servers }: { servers: HubSnapshot["servers"] }) {
  const { data, error } = useSWR("/api/diagnostics/memory", async url => {
    const response = await fetch(url)
    if (!response.ok) throw Error(`Не удалось получить память: HTTP ${response.status}`)
    return response.json() as Promise<{pid: number; memory: {rss: number; heapUsed: number; external: number; arrayBuffers: number}; availableMb: number; totalMb: number}>
  }, { refreshInterval: 5000 })
  return <div className="space-y-4">
    {error && <p role="alert" className="text-destructive">{String(error)}</p>}
    <div className="grid gap-4 sm:grid-cols-3">
      <div className="rounded-xl border p-4"><p className="text-sm text-muted-foreground">Свободно в системе</p><p className="mt-2 text-2xl tabular-nums">{data?.availableMb.toLocaleString("ru-RU") ?? "—"} МБ</p><p className="text-xs text-muted-foreground">из {data?.totalMb.toLocaleString("ru-RU") ?? "—"} МБ</p></div>
      <div className="rounded-xl border p-4"><div className="flex items-center text-sm text-muted-foreground">Процесс хаба<HelpTip>RSS процесса Node.js. Внешние MCP-процессы сюда не входят. PID помогает найти хаб в диспетчере задач Windows.</HelpTip></div><p className="mt-2 text-2xl tabular-nums">{data ? mb(data.memory.rss) : "—"} МБ</p><p className="text-xs text-muted-foreground">PID {data?.pid ?? "—"}</p></div>
      <div className="rounded-xl border p-4"><div className="inline-flex items-center text-sm text-muted-foreground">Внутри хаба<HelpTip>Это показатели одного процесса, их нельзя прибавлять к RSS. Внешние выделения включают связанные с JavaScript нативные данные, а не память отдельных MCP-серверов.</HelpTip></div><p className="mt-2 text-sm">Объекты JavaScript: {data ? mb(data.memory.heapUsed) : "—"} МБ</p><p className="text-sm">Внешние выделения: {data ? mb(data.memory.external) : "—"} МБ</p></div>
    </div>
    <div className="overflow-x-auto rounded-xl border"><table className="w-full text-left text-sm"><caption className="p-4 text-left font-medium">Замеры MCP-серверов</caption><thead className="bg-muted/40"><tr><th className="p-3">Сервер</th><th className="p-3">Память</th><th className="p-3">Время замера</th></tr></thead><tbody>
      {servers.filter(server => !server.virtual).map(server => <tr key={server.name} className="border-t"><td className="p-3">{server.name}</td><td className="p-3 tabular-nums">{server.memory?.bytes != null ? `${mb(server.memory.bytes)} МБ` : "Нет замера"}</td><td className="p-3 text-muted-foreground">{server.memory?.measuredAt ? new Date(server.memory.measuredAt).toLocaleTimeString("ru-RU") : "—"}</td></tr>)}
    </tbody></table></div>
    <p className="text-xs text-muted-foreground">Замеры серверов могут быть сделаны в разное время. Общие страницы памяти процессов могут пересекаться — сумма не равна занятой памяти Windows.</p>
  </div>
}
