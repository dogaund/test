"use client"
import { useState } from "react"
import { Braces, ChevronDown } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { HelpTip } from "./help-tip"
import type { CodeIndexSettings } from "@/lib/mcp-hub/types"

/**
 * ТЗ «Гибридный мульти-языковой кодовый индекс»: карточка настроек в разделе
 * «Поведение агента». Всё включено ПО УМОЛЧАНИЮ — выключается здесь.
 *
 * Главная галочка гасит 4 нативных инструмента (code_outline / code_search /
 * code_symbol / code_impact) и закрывает SQLite-индекс + воркер; повторное
 * включение возвращает всё без перезапуска хаба. Индекс живёт в
 * `.mcp-hub-cache/code-graphs/` и в бэкапы состояния не попадает.
 */
export function CodeIndexCard({
  settings,
  onChange,
}: {
  settings: CodeIndexSettings
  onChange: (partial: Partial<CodeIndexSettings>) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [optimistic, setOptimistic] = useState<Partial<CodeIndexSettings> | null>(null)
  const [openDetails, setOpenDetails] = useState(false)
  const shown = { ...settings, ...(optimistic ?? {}) }

  async function patch(next: Partial<CodeIndexSettings>) {
    setBusy(true)
    setOptimistic({ ...(optimistic ?? {}), ...next })
    try {
      await onChange(next)
    } catch {
      setOptimistic(null) // не сохранилось — откатываемся к снапшоту
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Braces className="size-4 text-muted-foreground" aria-hidden="true" />
          Гибридный кодовый индекс (JS/Node/TS/HTML/CSS)
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {/* Главная галочка — первое действие карточки. */}
        <div className="flex items-center justify-between gap-4">
          <div className="inline-flex min-w-0 items-center gap-1">
            <Label htmlFor="code-index-enabled" className="cursor-pointer text-sm font-normal">
              Символьная навигация по коду
            </Label>
            <HelpTip label="Пояснение к настройке">
              Встроенный индекс понимает функции/классы в JS и TS, CSS-правила и переменные, DOM-узлы,
              inline style=&quot;…&quot; и onclick=&quot;…&quot; в HTML — включая композитные однофайловые
              страницы. Работает за 0 МБ дочерних процессов: вместо чтения файла на 900+ строк агент
              получает компактный скелет (~200 токенов) и точные тела символов. Выключение убирает
              инструменты code_outline / code_search / code_symbol / code_impact и закрывает индекс.
            </HelpTip>
          </div>
          <Switch
            id="code-index-enabled"
            checked={shown.enabled}
            disabled={busy}
            onCheckedChange={value => void patch({ enabled: value })}
          />
        </div>

        {/* Порог авто-оглавления: read_file больших файлов отдаёт скелет. */}
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <div className="flex items-center justify-between gap-4">
            <div className="inline-flex min-w-0 items-center gap-1">
              <Label htmlFor="code-index-threshold" className="cursor-pointer text-sm font-normal">
                Авто-оглавление вместо полного чтения
              </Label>
              <HelpTip label="Пояснение к настройке">
                Полное чтение файла длиннее порога (без диапазона строк и без свежей правки этого
                файла) отдаёт компактный скелет вместо сырой простыни. Повторный запрос того же файла
                отдаёт полный текст — зацикливание исключено. 0 — отключить перехват, всегда читать
                сырой текст.
              </HelpTip>
            </div>
            <div className="flex items-center gap-2">
              <input
                id="code-index-threshold"
                type="number"
                min={0}
                max={5000}
                step={50}
                disabled={busy || !shown.enabled}
                className="w-24 rounded border bg-background px-2 py-1 text-right text-sm tabular-nums disabled:opacity-50"
                value={shown.skeletonReadThresholdLines}
                onChange={event => {
                  const value = Math.max(0, Math.min(5000, Math.floor(Number(event.target.value) || 0)))
                  void patch({ skeletonReadThresholdLines: value })
                }}
              />
              <span className="text-xs text-muted-foreground">строк</span>
            </div>
          </div>
        </div>

        {/* Ленивые внешние MCP: serena/codebase-memory не поднимаются на Web/Node. */}
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <div className="flex items-center justify-between gap-4">
            <div className="inline-flex min-w-0 items-center gap-1">
              <Label htmlFor="code-index-lazy-external" className="cursor-pointer text-sm font-normal">
                Не поднимать внешние анализаторы на чистом Web/Node
              </Label>
              <HelpTip label="Пояснение к настройке">
                Когда в проекте только JS/TS/HTML/CSS, внешние codebase-memory-mcp (~184 МБ) и serena
                (~431 МБ) не нужны — роутер кода отвечает подсказкой, а не поднимает процессы.
                Снимите галочку, чтобы всегда предлагать внешний контур для не-веб языков и
                LSP-проверки типов.
              </HelpTip>
            </div>
            <Switch
              id="code-index-lazy-external"
              checked={shown.hybridLazyExternalMcp}
              disabled={busy || !shown.enabled}
              onCheckedChange={value => void patch({ hybridLazyExternalMcp: value })}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Макс. размер индексируемого файла: <span className="text-foreground">{Math.round(shown.maxFileBytes / 1024)} КБ</span>
            {" · индекс: "}
            <span className="font-mono text-foreground">.mcp-hub-cache/code-graphs/</span>
            {" (в бэкапы состояния не входит)"}
          </p>
        </div>

        <Collapsible open={openDetails} onOpenChange={setOpenDetails}>
          <CollapsibleTrigger className="flex w-fit items-center gap-1 text-xs text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground">
            {openDetails ? "Свернуть" : "Подробнее"}
            <ChevronDown className={`size-3 transition-transform ${openDetails ? "rotate-180" : ""}`} aria-hidden="true" />
          </CollapsibleTrigger>
          <CollapsibleContent className="flex flex-col gap-3 pt-3">
            <p className="text-xs leading-relaxed text-muted-foreground">
              Четыре инструмента индекса заменяют чтение целых файлов: <span className="font-mono text-foreground">code_outline</span> —
              скелет файла или обзор папки, <span className="font-mono text-foreground">code_search</span> — поиск символов
              ( camelCase, кириллица, CSS-переменные, роуты), <span className="font-mono text-foreground">code_symbol</span> — точное
              тело символа со связями, <span className="font-mono text-foreground">code_impact</span> — кто вызывает функцию (включая
              onclick в HTML), какие стили влияют на элемент, какой фронтенд бьёт в Node-роут.
            </p>
            <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-3">
              <p className="text-xs font-medium text-foreground">Что понимает индекс</p>
              <ul className="flex list-disc flex-col gap-1 pl-4 text-xs leading-relaxed text-muted-foreground">
                <li>Композитные .html: несколько &lt;script&gt; и &lt;style&gt;, importmap, шаблоны EJS/Handlebars, внутритеговые style= и on*=.</li>
                <li>Конфликт специфичности: inline style=&quot;display:none !important&quot; против CSS-правила — индекс помечает ⚠ INLINE OVERRIDE.</li>
                <li>Node.js: require/module.exports и ESM-импорты, Express/Fastify-роуты, сшивка fetch(&apos;/api/…&apos;) ↔ app.post(&apos;/api/…&apos;).</li>
                <li>Правки в обход хаба (prettier, git checkout): перед ответом сверяются mtime/size, один файл перепарсивается за миллисекунды.</li>
              </ul>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Инварианты: системный промпт и история чата не меняются ни на байт (кэш провайдера
              живёт); индексация идёт в фоновом воркере, главный поток читает SQLite только в режиме
              readonly; package.json и pnpm-lock.yaml не трогаются — ноль новых зависимостей.
            </p>
          </CollapsibleContent>
        </Collapsible>
      </CardContent>
    </Card>
  )
}
