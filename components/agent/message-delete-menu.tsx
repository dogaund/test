"use client"

import { useState } from "react"
import { Trash2 } from "lucide-react"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu"
import type { MessageDeleteMode } from "@/lib/mcp-hub/agent/types"

export function MessageDeleteMenu({ onDelete }: { onDelete: (mode: MessageDeleteMode) => void }) {
  const [open, setOpen] = useState(false)
  return <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger openOnHover delay={100} closeDelay={150}
      className="rounded p-0.5 hover:bg-muted hover:text-destructive"
      aria-label="Удалить только это сообщение" title="Удалить текущее; наведите для удаления диапазона"
      onPointerDown={event => event.preventBaseUIHandler()}
      onMouseDown={event => event.preventBaseUIHandler()}
      onClick={event => { event.preventBaseUIHandler(); setOpen(false); onDelete("current") }}>
      <Trash2 className="h-3 w-3" />
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-auto min-w-56" aria-label="Удаление сообщений">
      <DropdownMenuItem variant="destructive" onClick={() => onDelete("following")}>Текущее и последующие</DropdownMenuItem>
      <DropdownMenuItem variant="destructive" onClick={() => onDelete("previous")}>Текущее и предыдущие</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
}
