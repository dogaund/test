"use client"

import { useState } from "react"
import { Brain, Check } from "lucide-react"
import type { AgentModelOption } from "@/lib/mcp-hub/delegate/types"
import { supportsReasoningEffort } from "@/lib/mcp-hub/delegate/reasoning-options"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"

const LABELS: Record<string, string> = {
  none: "Без размышления", minimal: "Минимальное", low: "Низкое", medium: "Среднее",
  high: "Высокое", xhigh: "Очень высокое", max: "Максимальное", default: "По умолчанию API",
  on: "Мышление включено", off: "Мышление выключено",
}

export function EffortSelector({ model, value, disabled, onChange, onOpen }: {
  model: AgentModelOption
  value: string | number | null
  disabled?: boolean
  onChange: (value: string | number | null) => void
  onOpen?: () => void
}) {
  const [budgetOpen, setBudgetOpen] = useState(false)
  const [draft, setDraft] = useState("")
  const options = model.reasoningOptions ?? []
  const budget = options.find((option) => option.type === "budget_tokens")
  const minimum = Math.max(1, budget?.min ?? 1)
  const maximum = Math.min(budget?.max ?? Number.MAX_SAFE_INTEGER, (model.maxOutputTokens ?? Number.MAX_SAFE_INTEGER) - 1)
  const levels = [...new Set(options.flatMap((option) => option.type === "effort" ? option.values :
    option.type === "toggle" ? ["on", "off"] : []))]
  const parsed = draft.trim() ? Number(draft) : NaN
  const validBudget = supportsReasoningEffort(parsed, budget ? [budget] : []) && parsed <= maximum
  const validValue = value !== null && supportsReasoningEffort(value, options)
  const label = value !== null ? typeof value === "number" ? `${value} ток.` : value : "auto"
  const poolDefault = model.reasoningEffort

  if (!options.length && value === null) return null
  return <>
    <DropdownMenu onOpenChange={(open) => { if (open) onOpen?.() }}>
      <DropdownMenuTrigger
        disabled={disabled}
        aria-label="выбрать effort"
        title="Глубина размышления выбранной модели"
        className="flex h-8 max-w-36 shrink-0 items-center gap-1 rounded-md px-2 font-mono text-[11px] text-muted-foreground hover:bg-secondary disabled:opacity-50"
      >
        <Brain className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">Effort: {label}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <div className="px-2 py-1.5 text-xs text-muted-foreground">Глубина размышления</div>
        {value !== null && !validValue && <p className="px-2 py-1 text-xs text-destructive">
          Сохранённое значение больше не поддерживается. Выберите другое или сбросьте настройку.
        </p>}
        <DropdownMenuItem onClick={() => onChange(null)} className="gap-2">
          <Check className={cn("h-3.5 w-3.5", value === null ? "opacity-100" : "opacity-0")} />
          <span>По умолчанию пула{poolDefault !== undefined ? ` (${poolDefault})` : ""}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {levels.map((level) => <DropdownMenuItem key={level} onClick={() => onChange(level)} className="gap-2">
          <Check className={cn("h-3.5 w-3.5", value === level ? "opacity-100" : "opacity-0")} />
          <span className="flex-1">{LABELS[level] ?? level}</span>
          <span className="font-mono text-[10px] text-muted-foreground">{level}</span>
        </DropdownMenuItem>)}
        {budget && <DropdownMenuItem disabled={maximum < minimum} onClick={() => {
          const initial = typeof value === "number" ? value : budget.default ?? Math.max(minimum, 4096)
          setDraft(String(Math.min(Math.max(initial, minimum), maximum)))
          setBudgetOpen(true)
        }}>Бюджет токенов…</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
    <Dialog open={budgetOpen} onOpenChange={setBudgetOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Бюджет размышления</DialogTitle>
          <DialogDescription>Часть выходных токенов, которую модель может потратить на размышление.</DialogDescription>
        </DialogHeader>
        <Label htmlFor="chat-thinking-budget">Токены: от {minimum} до {maximum}</Label>
        <Input id="chat-thinking-budget" type="number" min={minimum} max={maximum} step={1}
          value={draft} onChange={(event) => setDraft(event.target.value)} disabled={disabled} />
        <Button disabled={disabled || !validBudget} onClick={() => {
          if (!validBudget) return
          onChange(parsed)
          setBudgetOpen(false)
        }}>Применить</Button>
      </DialogContent>
    </Dialog>
  </>
}
