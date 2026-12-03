"use client"
import { HelpTip } from "./help-tip"

import { useState } from "react"
import { AlertTriangle, Terminal } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Switch } from "@/components/ui/switch"

interface BashAccessCardProps {
  enabled: boolean
  onChange: (enabled: boolean) => Promise<void>
}

/**
 * Плитка «Доступ к консоли».
 *
 * Отличается от плиток директорий и сайтов тем, что галочка здесь не ослабляет
 * фильтр, а добавляет инструмент: пока она снята, run_command не публикуется в
 * tools/list и его вызов отклоняется. Поэтому по умолчанию галочка снята, а во
 * включённом состоянии показывается предупреждение — обратной проверки «что
 * именно за команда» у консоли нет.
 */
export function BashAccessCard({ enabled, onChange }: BashAccessCardProps) {
  const [pending, setPending] = useState(false)

  const toggle = async (next: boolean) => {
    setPending(true)
    try {
      await onChange(next)
    } finally {
      setPending(false)
    }
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm flex items-center gap-2">
          <Terminal className="size-4 text-muted-foreground" />
          Доступ к консоли
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        <div className="flex items-start justify-between gap-3 rounded-md border px-3 py-2.5">
          <div className="flex flex-col gap-0.5">
            <div className="inline-flex items-center gap-1"><label htmlFor="bash-enabled" className="text-xs font-medium">
              Разрешить run_command
            </label><HelpTip>Запуск сборок, тестов, git и других команд выполняет сам хаб. Рабочая папка ограничивается списком разрешённых директорий. Поддерживаются Windows, Linux и macOS.</HelpTip></div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {enabled
                ? "Модель может выполнять команды в оболочке этой машины"
                : "Доступа к консоли нет: инструмент скрыт и вызов отклоняется"}
            </p>
          </div>
          <Switch
            id="bash-enabled"
            checked={enabled}
            disabled={pending}
            onCheckedChange={toggle}
            aria-label="Разрешить доступ к консоли"
          />
        </div>

        {enabled && (<div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5">
            <AlertTriangle className="size-4 shrink-0 text-destructive mt-px" aria-hidden="true" />
            <p className="text-xs text-destructive leading-relaxed">
              Команды выполняются без подтверждения и с правами процесса хаба. Оставляйте галочку включённой
              только для клиентов, которым доверяете.
            </p>
          </div>)}

      </CardContent>
    </Card>
  )
}
