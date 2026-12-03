"use client"

import { BarChart3, Download, History, PiggyBank, Repeat, SearchIcon, Zap } from "lucide-react"
import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import type { AllTimeUsage, CleanupRule, RuleStat, SearchStatsSnapshot, UsageSnapshot } from "@/lib/mcp-hub/usage-stats"

function formatChars(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} млн`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)} тыс`
  return String(n)
}

/** Человекочитаемые названия правил экономии (ТЗ п.6). */
const RULE_LABELS: Record<CleanupRule, string> = {
  minify: "minify JSON",
  tsv: "JSON→TSV",
  dedup: "дедуп",
  diff: "diff",
  noiseFilter: "фильтр шума",
  ansi: "ANSI-очистка",
  base64: "base64→файл",
  stacktrace: "стектрейсы",
  collapse: "схлоп. строк",
  listCap: "схлоп. списков",
  sinceFilter: "since-фильтр",
  truncate: "кап размера",
  delegate: "делегирование",
}

/** «Байт до/после» по каждому правилу экономии за сессию (ТЗ п.6). */
function RuleSavings({ rules }: { rules: RuleStat[] }) {
  if (rules.length === 0) return null
  const maxSaved = Math.max(...rules.map((r) => r.saved))
  return (
    <div className="flex flex-col gap-1.5 border-t border-border pt-3">
      <p className="text-xs font-medium text-foreground">Экономия по правилам (байт до → после)</p>
      <ul className="flex flex-col gap-1.5" aria-label="Экономия по правилам">
        {rules.map((r) => (
          <li key={r.rule} className="flex items-center gap-2 text-xs">
            <span className="w-28 shrink-0 truncate" title={`Правило «${RULE_LABELS[r.rule] ?? r.rule}», срабатываний: ${r.hits}`}>
              {RULE_LABELS[r.rule] ?? r.rule}
            </span>
            <span className="relative h-2 flex-1 overflow-hidden rounded-full bg-muted">
              <span
                className="absolute inset-y-0 left-0 rounded-full bg-success"
                style={{ width: maxSaved > 0 ? `${Math.max(2, (r.saved / maxSaved) * 100)}%` : "0%" }}
                aria-hidden="true"
              />
            </span>
            <span className="w-32 shrink-0 text-right tabular-nums text-muted-foreground">
              {formatChars(r.bytesBefore)} → {formatChars(r.bytesAfter)}
            </span>
            <span className="w-16 shrink-0 text-right tabular-nums text-success" title="Сэкономлено этим правилом">
              −{formatChars(r.saved)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Подписи состояния модели: общие для статистики и карточки настроек. */
export const SEMANTIC_STATE_LABELS: Record<string, string> = {
  idle: "не загружена",
  loading: "загрузка…",
  ready: "готова",
  failed: "недоступна",
  disabled: "выключена",
}

/** Метрики каскадного поиска search_tools: уровни L0/L1/L2, латентность, промахи. */
function SearchStats({ search }: { search: SearchStatsSnapshot }) {
  const levels = [
    { key: "L0", label: "точное имя", stats: search.byLevel.l0 },
    { key: "L1", label: "BM25", stats: search.byLevel.l1 },
    { key: "L2", label: "семантика", stats: search.byLevel.l2 },
  ]
  return (
    <div className="flex flex-col gap-1.5 border-t border-border pt-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1">
          <SearchIcon className="size-3.5" aria-hidden="true" />
          <span className="tabular-nums text-foreground">{search.totalSearches.toLocaleString("ru-RU")}</span>
          поисков search_tools
        </span>
        <span title="Модель после поиска вызвала тул вне топ-3 выдачи — главная метрика качества">
          промахов: <span className="tabular-nums text-foreground">{search.misses.toLocaleString("ru-RU")}</span>
        </span>
        {search.lastTopScore !== null && (
          <span title="Скор топ-результата последнего поиска">
            последний топ-скор:{" "}
            <span className="tabular-nums text-foreground">{search.lastTopScore.toFixed(2)}</span>
          </span>
        )}
        <span title="Состояние модели эмбеддингов Model2Vec (уровень 2). Включается галочкой на вкладке «Настройки»">
          семантика:{" "}
          <span className="text-foreground">
            {SEMANTIC_STATE_LABELS[search.semanticState] ?? search.semanticState}
          </span>
        </span>
      </div>
      {search.totalSearches > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {levels.map((l) => (
            <span key={l.key} title={`Запросов, отвеченных уровнем ${l.key} (${l.label}); средняя латентность уровня`}>
              {l.key} {l.label}:{" "}
              <span className="tabular-nums text-foreground">{l.stats.answered.toLocaleString("ru-RU")}</span>
              {l.stats.answered > 0 && (
                <span className="tabular-nums"> · {l.stats.avgLatencyMs.toLocaleString("ru-RU")} мс</span>
              )}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

/** Форматирует дату YYYY-MM-DD в локальную ru-запись (для «с такого-то дня»). */
function formatDate(date: string | null): string {
  if (!date) return "—"
  const [y, m, d] = date.split("-")
  return `${d}.${m}.${y}`
}

/**
 * Персистентная сводка «за всё время»: сумма посуточной истории, которая
 * переживает рестарт хаба (ТЗ п.1). Показывается только при наличии истории.
 */
function AllTimeSummary({ allTime }: { allTime: AllTimeUsage }) {
  if (allTime.calls === 0) return null
  return (
    <div className="flex flex-col gap-1.5 border-t border-border pt-3">
      <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <History className="size-3.5 text-muted-foreground" aria-hidden="true" />
        За всё время (с {formatDate(allTime.since)}, {allTime.days.toLocaleString("ru-RU")} дн.)
      </p>
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1">
          <Zap className="size-3.5" aria-hidden="true" />
          <span className="tabular-nums text-foreground">{allTime.calls.toLocaleString("ru-RU")}</span>
          вызовов
        </span>
        <span className="flex items-center gap-1" title="Символы, реально отданные агенту за всё время">
          <span className="tabular-nums text-foreground">{formatChars(allTime.sentChars)}</span>
          симв. отдано
        </span>
        <span className="flex items-center gap-1" title="Сэкономлено хабом за всё время (сумма по дням)">
          <PiggyBank className="size-3.5 text-success" aria-hidden="true" />
          <span className="tabular-nums text-foreground">{formatChars(allTime.savedChars)}</span>
          сэкономлено
        </span>
        <span
          className="flex items-center gap-1"
          title="Кэш-хиты + «без изменений» + диффы вместо полных результатов за всё время"
        >
          <Repeat className="size-3.5" aria-hidden="true" />
          <span className="tabular-nums text-foreground">
            {(allTime.cacheHits + allTime.dedupHits + allTime.diffHits).toLocaleString("ru-RU")}
          </span>
          кэш/дедуп/дифф
        </span>
      </div>
    </div>
  )
}

/** Кнопки экспорта накопленных метрик (JSON/CSV) через /api/stats/export (ТЗ п.1). */
function ExportButtons() {
  const linkClass = cn(buttonVariants({ variant: "outline", size: "sm" }), "h-7 gap-1 px-2 text-xs")
  return (
    <div className="flex items-center gap-1">
      <a href="/api/stats/export?format=json" className={linkClass} title="Скачать метрики и посуточную историю в JSON">
        <Download className="size-3.5" aria-hidden="true" />
        JSON
      </a>
      <a href="/api/stats/export?format=csv" className={linkClass} title="Скачать посуточную историю экономии в CSV">
        <Download className="size-3.5" aria-hidden="true" />
        CSV
      </a>
    </div>
  )
}

export function UsageStatsCard({ usage }: { usage?: UsageSnapshot }) {
  const top = usage?.top ?? []
  const maxSent = top.length > 0 ? Math.max(...top.map((t) => t.sentChars)) : 0
  const allTime = usage?.allTime

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-sm font-medium">
            <BarChart3 className="size-4 text-muted-foreground" aria-hidden="true" />
            Потребление контекста
          </CardTitle>
          <ExportButtons />
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {!usage || (usage.totalCalls === 0 && usage.search.totalSearches === 0) ? (
          <>
            <p className="text-sm text-muted-foreground">
              {allTime && allTime.calls > 0
                ? "В этой сессии хаба ещё не было вызовов, но накопленная за прошлые дни история сохранена."
                : "Пока нет вызовов через хаб. Статистика появится после первых обращений агента."}
            </p>
            {allTime && <AllTimeSummary allTime={allTime} />}
          </>
        ) : (
          <>
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
              <span className="flex items-center gap-1">
                <Zap className="size-3.5" aria-hidden="true" />
                <span className="tabular-nums text-foreground">{usage.totalCalls.toLocaleString("ru-RU")}</span>
                вызовов
              </span>
              <span className="flex items-center gap-1" title="Символы, реально отданные агенту">
                <span className="tabular-nums text-foreground">{formatChars(usage.totalSentChars)}</span>
                симв. отдано
              </span>
              <span
                className="flex items-center gap-1"
                title="Сэкономлено чисткой, дедупом, диффами, фильтрами и капами"
              >
                <PiggyBank className="size-3.5 text-success" aria-hidden="true" />
                <span className="tabular-nums text-foreground">{formatChars(usage.totalSavedChars)}</span>
                сэкономлено
              </span>
              <span
                className="flex items-center gap-1"
                title="Кэш-хиты + «без изменений» + диффы вместо полных результатов"
              >
                <Repeat className="size-3.5" aria-hidden="true" />
                <span className="tabular-nums text-foreground">
                  {(usage.cacheHits + usage.dedupHits + usage.diffHits).toLocaleString("ru-RU")}
                </span>
                кэш/дедуп/дифф
              </span>
            </div>
            <ul className="flex flex-col gap-1.5" aria-label="Топ инструментов по потреблению">
              {top.map((t) => (
                <li key={`${t.server}__${t.tool}`} className="flex items-center gap-2 text-xs">
                  <span className="w-44 shrink-0 truncate font-mono" title={`${t.server}__${t.tool}`}>
                    {t.server}__{t.tool}
                  </span>
                  <span className="relative h-2 flex-1 overflow-hidden rounded-full bg-muted">
                    <span
                      className="absolute inset-y-0 left-0 rounded-full bg-primary"
                      style={{ width: maxSent > 0 ? `${Math.max(2, (t.sentChars / maxSent) * 100)}%` : "0%" }}
                      aria-hidden="true"
                    />
                  </span>
                  <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">
                    {formatChars(t.sentChars)}
                  </span>
                  <span
                    className="w-20 shrink-0 text-right tabular-nums text-success"
                    title="Сэкономлено хабом на этом инструменте"
                  >
                    −{formatChars(t.savedChars)}
                  </span>
                </li>
              ))}
            </ul>
            <RuleSavings rules={usage.rules ?? []} />
            <SearchStats search={usage.search} />
            {allTime && <AllTimeSummary allTime={allTime} />}
          </>
        )}
      </CardContent>
    </Card>
  )
}
