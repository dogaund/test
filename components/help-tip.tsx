"use client"

import { useState, type ReactNode } from "react"
import { CircleHelp } from "lucide-react"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

export function HelpTip({ children, label = "Пояснение", icon, className }: { children: ReactNode; label?: string; icon?: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false)
  return <TooltipProvider delay={150}><Tooltip open={open} onOpenChange={setOpen}>
    <TooltipTrigger type="button" aria-label={label} onClick={() => setOpen(true)} onBlur={() => setOpen(false)} className={cn("ml-1 inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring", className)}>
      {icon ?? <CircleHelp className="size-3.5" aria-hidden="true" />}
    </TooltipTrigger>
    <TooltipContent className="max-w-sm text-xs leading-relaxed">{children}</TooltipContent>
  </Tooltip></TooltipProvider>
}
