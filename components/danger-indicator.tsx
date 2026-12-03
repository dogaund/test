"use client"

/**
 * Индикатор опасных галочек в шапке дашборда.
 *
 * Показывает число ВКЛЮЧЁННЫХ опасных позиций (инструменты + глобальные
 * тумблеры), по клику раскрывает список: что, где включено и почему опасно,
 * с кнопкой «выключить все». Сам ничего не выключает — родитель передаёт
 * onDisableAll, потому что выключение размазано по трём API (tools у
 * серверов, /api/config для bash/директорий/сайтов), и эти ручки уже живут
 * в hub-dashboard.
 *
 * Зелёный «щит: 0 опасных» при пустом списке рисуем сознательно: отсутствие
 * индикатора неотличимо от «индикатор не работает», а владельцу важно
 * видеть подтверждение, что поверхность атаки закрыта.
 */

import { useState } from "react"
import { ShieldAlert, ShieldCheck, Loader2 } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { DangerItem } from "@/lib/mcp-hub/danger-audit"

interface DangerIndicatorProps {
  items: DangerItem[]
  /** Выключить все перечисленные позиции разом. */
  onDisableAll: (items: DangerItem[]) => Promise<void>
}

export function DangerIndicator({ items, onDisableAll }: DangerIndicatorProps) {
  const [pending, setPending] = useState(false)
  const count = items.length

  const disableAll = async () => {
    setPending(true)
    try {
      await onDisableAll(items)
    } finally {
      setPending(false)
    }
  }

  if (count === 0) {
    return (
      <span
        className="flex items-center gap-1.5 text-sm"
        title="Опасных галочек не включено: нет инструментов исполнения кода, удаления данных и внешних изменений; списки директорий и сайтов применяются."
      >
        <ShieldCheck className="size-4 text-success" aria-hidden="true" />
        <span className="text-muted-foreground">0 опасных</span>
      </span>
    )
  }

  return (
    <DropdownMenu>
      {/* Base UI (не Radix): свой элемент триггера передаётся через render,
          а не через asChild. */}
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-sm text-destructive transition-colors hover:bg-destructive/10"
            aria-label={`Включено опасных галочек: ${count}. Открыть список`}
          >
            <ShieldAlert className="size-4" aria-hidden="true" />
            <span className="tabular-nums">{count}</span>
            <span>опасн{count === 1 ? "ая" : count < 5 ? "ые" : "ых"}</span>
          </button>
        }
      />
      <DropdownMenuContent align="end" className="w-96 max-h-[70vh] overflow-y-auto">
        {/* Обычные div вместо DropdownMenuLabel/Separator: в Base UI
            GroupLabel обязан жить внутри Menu.Group, а здесь шапка меню —
            просто заголовок с кнопкой, не пункт меню. */}
        <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs font-medium">
          <span>Включено опасных: {count}</span>
          <Button
            variant="destructive"
            size="sm"
            className="h-6 px-2 text-xs"
            disabled={pending}
            onClick={() => void disableAll()}
          >
            {pending && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
            Выключить все
          </Button>
        </div>
        <div className="-mx-1 my-1 h-px bg-border" role="separator" />
        {items.map((item, i) => (
          <div key={item.key} className={cn("px-2 py-1.5", i > 0 && "border-t border-border/40")}>
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-mono text-xs text-destructive">{item.name}</span>
              <span className="rounded bg-destructive/15 px-1 py-px text-[10px] text-destructive">{item.label}</span>
            </div>
            <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{item.reason}</p>
            <p className="mt-0.5 text-[10px] text-muted-foreground/70">Выключается: {item.location}</p>
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
