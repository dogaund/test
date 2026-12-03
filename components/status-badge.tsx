import { cn } from "@/lib/utils"
import type { ServerStatus } from "@/lib/mcp-hub/types"

const STATUS_META: Record<ServerStatus, { label: string; dot: string; text: string }> = {
  connected: { label: "Подключён", dot: "bg-success", text: "text-success" },
  connecting: { label: "Подключение", dot: "bg-warning animate-pulse", text: "text-warning" },
  error: { label: "Ошибка", dot: "bg-destructive", text: "text-destructive" },
  degraded: { label: "Degraded", dot: "bg-warning", text: "text-warning" },
  disconnected: { label: "Отключён", dot: "bg-muted-foreground", text: "text-muted-foreground" },
  disabled: { label: "Выключен", dot: "bg-muted-foreground/50", text: "text-muted-foreground/70" },
}

export function StatusBadge({ status, className }: { status: ServerStatus; className?: string }) {
  const meta = STATUS_META[status]
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs font-medium", meta.text, className)}>
      <span className={cn("size-2 rounded-full", meta.dot)} aria-hidden="true" />
      {meta.label}
    </span>
  )
}
