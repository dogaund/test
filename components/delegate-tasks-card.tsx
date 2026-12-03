"use client"

import { useState } from "react"
import useSWR from "swr"
import {
  Ban,
  CheckCircle2,
  ChevronRight,
  Clock,
  Eye,
  Gauge,
  ImageOff,
  Layers,
  Loader2,
  ListChecks,
  PiggyBank,
  RefreshCw,
  Repeat,
  XCircle,
  Zap,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import { DelegateFileEdits, type FileEditView } from "@/components/delegate-file-edits"
import type {
  DelegateRequest,
  EffectiveBudget,
  FailureReason,
  StepResult,
  StepStatus,
  TaskStatus,
  WorkerLogEntry,
} from "@/lib/mcp-hub/delegate/types"
import { WORKER_LOG_TEXT_MAX } from "@/lib/mcp-hub/delegate/types"

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.error ?? `Ошибка API: ${res.status}`)
  }
  return res.json()
}

interface TaskRow {
  id: string
  status: TaskStatus
  provider: string | null
  model: string | null
  task: string
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  attempt: number
  iterations: number
  workerTokens: number
  free: boolean
  stepsTotal: number
  stepsVerified: number
  visionDowngraded: boolean
  reason?: FailureReason
  async: boolean
  /**
   * Д68: задача — прямое обращение к названной паре провайдер+модель. Идёт мимо
   * удержаний пула, поэтому у неё нет ни ожидания лимита, ни failover; лейбл
   * «direct» в строке объясняет это отличие.
   */
  direct?: boolean
  /**
   * Задачу вёл оркестратор из пула ROUTER. Объясняет повышенный расход токенов:
   * платим и за оркестратора, и за воркеров.
   */
  routed?: boolean
  /** Сколько подзадач роздано воркерам (0 — оркестратор ответил сам). */
  workerSubtasks?: number
  /** У подзадачи — id её оркестратора: отличает поручение от прямого запроса. */
  parentTaskId?: string
  /** ROUTER включён, но кандидатов не нашлось — задача ушла прямым путём. */
  routerDowngradeReason?: string
  /** §5.4: итог критик-ревью — счётчики вердикта либо причина пропуска/провала. */
  critic?: {
    confirmed?: number
    rejected?: number
    missed?: number
    skipped?: string
    failed?: boolean
  }
}

interface TaskDetail extends Omit<TaskRow, "task" | "workerTokens" | "stepsTotal" | "stepsVerified"> {
  request: DelegateRequest
  workerTokensIn: number
  workerTokensOut: number
  steps: StepResult[]
  summary: string
  artifacts: Record<string, string>
  log: WorkerLogEntry[]
  toolResultChars: number
  effectiveBudget: EffectiveBudget | null
  savedBreakdown: { toolResultChars: number; responseChars: number; savedTokens: number } | null
  bruteAttempts: number | null
  bruteWinner: number | null
  bruteIgnored: boolean
  /** ДЕ25: построчный отчёт о правках файлов; пустой массив — правок не было. */
  fileEdits: FileEditView[]
}

const STATUS_META: Record<
  TaskStatus,
  { label: string; variant: "default" | "secondary" | "destructive" | "outline"; spin?: boolean }
> = {
  queued: { label: "в очереди", variant: "secondary" },
  running: { label: "выполняется", variant: "default", spin: true },
  verifying: { label: "верификация", variant: "default", spin: true },
  done: { label: "готово", variant: "default" },
  failed: { label: "провал", variant: "destructive" },
  escalated: { label: "эскалация", variant: "destructive" },
  cancelled: { label: "отменено", variant: "outline" },
}

const STEP_META: Record<StepStatus, { label: string; className: string }> = {
  verified: { label: "проверено", className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" },
  failed: { label: "провал", className: "bg-destructive/15 text-destructive" },
  unverifiable: { label: "непроверяемо", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  unverified: { label: "без проверки", className: "bg-muted text-muted-foreground" },
  pending: { label: "ожидает", className: "bg-muted text-muted-foreground" },
}

const REASON_LABEL: Record<FailureReason, string> = {
  verification_failed: "верификация не пройдена",
  budget_exhausted: "исчерпан бюджет",
  provider_error: "ошибка провайдера",
  quota_exhausted: "лимиты исчерпаны",
  timeout: "таймаут",
  cancelled: "отменено пользователем",
  hub_restarted: "перезапуск хаба",
  no_provider: "нет доступного провайдера",
  low_memory: "не хватает ОЗУ",
  context_overflow: "запрос не влезает в окно",
}

const ACTIVE_STATUSES: TaskStatus[] = ["queued", "running", "verifying"]

/**
 * Отбрасывает префикс вендора: "openai/gpt-oss-120b" → "gpt-oss-120b".
 * Окно пула узкое (замерено на 557px), а вендор уже виден в колонке провайдера,
 * поэтому полный id только вытеснял бы текст задачи. Полное имя — в title.
 */
function shortModel(model: string): string {
  const i = model.lastIndexOf("/")
  return i === -1 ? model : model.slice(i + 1)
}

/**
 * Минуты и секунды из миллисекунд.
 *
 * Округляем СНАЧАЛА до целых секунд и только потом делим на минуты. Раньше минуты
 * брались через Math.floor, а остаток округлялся отдельно через Math.round — и на
 * 119 600 мс это давало невозможное «1м 60с» (видно живьём на задаче dt_11c6a).
 */
function fmtMinSec(ms: number): string {
  const total = Math.round(ms / 1000)
  return `${Math.floor(total / 60)}м ${total % 60}с`
}

function fmtDuration(from: number | null, to: number | null): string {
  if (!from) return "—"
  const end = to ?? Date.now()
  const ms = end - from
  if (ms < 1000) return `${ms} мс`
  // Порог по СЕКУНДАМ после округления: при 59 950 мс старая версия печатала
  // «60.0 с», потому что ветка выбиралась по сырым мс, а печаталось округлённое.
  if (Math.round(ms / 1000) < 60) return `${(ms / 1000).toFixed(1)} с`
  return fmtMinSec(ms)
}

/**
 * Время ПОСТАНОВКИ задачи. Раньше в строке была только длительность, поэтому
 * однотипные прогоны («Назови столицу Японии») сливались в неразличимый список:
 * понять, какая из них свежая, было нельзя. Дата добавляется только когда задача
 * не сегодняшняя — иначе она лишь занимает место.
 */
function fmtCreatedAt(ts: number): string {
  const d = new Date(ts)
  const time = d.toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
  const today = new Date()
  const sameDay =
    d.getDate() === today.getDate() && d.getMonth() === today.getMonth() && d.getFullYear() === today.getFullYear()
  return sameDay ? time : `${d.toLocaleDateString("ru", { day: "2-digit", month: "2-digit" })} ${time}`
}

function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms} мс`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec} с`
  return fmtMinSec(ms)
}

/**
 * Классифицирует системную строку лога по единому префиксу (§I.4), чтобы UI
 * подсвечивал тип без разбора содержимого. role=system с известным префиксом
 * получает свою иконку/цвет; остальное — нейтральный вид.
 */
/** Д69: русские подписи ролей лога. tool_call — намерение модели вызвать инструмент. */
const LOG_ROLE_LABELS: Partial<Record<WorkerLogEntry["role"], string>> = {
  reasoning: "мышление",
  tool_call: "вызов",
  tool: "результат",
}

function classifyLog(entry: WorkerLogEntry): {
  kind: "provider_retry" | "reassigned" | "verify" | "worker" | null
  className: string
} {
  if (entry.role !== "system") return { kind: null, className: "" }
  const text = entry.text
  if (text.startsWith("provider_retry:"))
    return { kind: "provider_retry", className: "border-amber-500/40 bg-amber-500/10" }
  if (text.startsWith("reassigned:"))
    return { kind: "reassigned", className: "border-blue-500/40 bg-blue-500/10" }
  if (text.startsWith("verify:")) return { kind: "verify", className: "border-emerald-500/40 bg-emerald-500/10" }
  if (text.startsWith("worker:")) return { kind: "worker", className: "" }
  return { kind: null, className: "" }
}

const LOG_KIND_META: Record<
  "provider_retry" | "reassigned" | "verify" | "worker",
  { label: string; icon: typeof RefreshCw; className: string }
> = {
  provider_retry: { label: "ретрай провайдера", icon: RefreshCw, className: "text-amber-600 dark:text-amber-400" },
  reassigned: { label: "переназначение", icon: Repeat, className: "text-blue-600 dark:text-blue-400" },
  verify: { label: "верификация", icon: CheckCircle2, className: "text-emerald-600 dark:text-emerald-400" },
  worker: { label: "воркер", icon: Eye, className: "text-muted-foreground" },
}

export function DelegateTasksCard() {
  const { data, error, mutate, isLoading } = useSWR<{ tasks: TaskRow[] }>("/api/delegate/tasks", fetcher, {
    refreshInterval: 2000,
  })
  const tasks = data?.tasks ?? []
  const [openId, setOpenId] = useState<string | null>(null)

  const cancelTask = async (id: string) => {
    await fetch(`/api/delegate/tasks/${encodeURIComponent(id)}`, { method: "DELETE" })
    void mutate()
  }

  const active = tasks.filter((t) => ACTIVE_STATUSES.includes(t.status)).length

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4 flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle className="text-sm flex items-center gap-2">
          <Layers className="size-4 text-muted-foreground" />
          Пул задач делегирования
        </CardTitle>
        {active > 0 && (
          <Badge variant="default" className="gap-1">
            <Loader2 className="size-3 animate-spin" />
            {active} активн.
          </Badge>
        )}
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground leading-relaxed">
          Задачи, порождённые инструментом <code className="font-mono">hub__delegate</code>. Обновляется вживую;
          нажмите на строку для деталей и отчёта воркера.
        </p>

        {error && !data ? (
          <p className="text-xs text-destructive">
            {error instanceof Error ? error.message : "Не удалось загрузить пул задач"}
          </p>
        ) : isLoading && !data ? (
          <p className="text-xs text-muted-foreground">Загрузка пула задач…</p>
        ) : tasks.length === 0 ? (
          <p className="text-xs text-muted-foreground rounded-md bg-muted/50 px-2.5 py-2">
            Задач пока нет. Как только оркестратор вызовет <code className="font-mono">hub__delegate</code>, они
            появятся здесь.
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {tasks.map((t) => {
              const meta = STATUS_META[t.status]
              return (
                <li key={t.id}>
                  {/* Не <button>: внутри строки живёт кнопка «Отменить», а вложенный
                      <button> в <button> невалиден в HTML и роняет гидрацию React. */}
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setOpenId(t.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault()
                        setOpenId(t.id)
                      }
                    }}
                    className="w-full cursor-pointer text-left rounded-lg border border-border bg-card px-3 py-2 flex items-center gap-3 hover:border-primary/50 transition-colors focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Badge variant={meta.variant} className="text-[10px] gap-1">
                          {meta.spin && <Loader2 className="size-3 animate-spin" />}
                          {meta.label}
                        </Badge>
                        {/* Д68: лейбл стоит сразу за статусом, в начале строки. В хвосте
                            (после провайдера и имени модели) на узком экране места уже нет,
                            и он уезжал на вторую строку — замер показал перенос при 557px. */}
                        {t.direct && (
                          <span
                            className="text-[10px] font-medium rounded border border-primary/40 text-primary px-1 py-px leading-none shrink-0"
                            title="Прямое обращение к названной паре провайдер+модель: мимо удержаний пула, без ожидания лимита и без failover"
                          >
                            direct
                          </span>
                        )}
                        {/* Оркестрация — одним компактным лейблом: строка и так тесная
                            (лейблы переносятся уже при 557px), поэтому число подзадач
                            дописываем сюда же, а не отдельным элементом. */}
                        {t.routed && (
                          <span
                            className="text-[10px] font-medium rounded border border-accent/50 text-accent-foreground bg-accent/20 px-1 py-px leading-none shrink-0 tabular-nums"
                            title={
                              t.workerSubtasks
                                ? `Задачу вёл оркестратор из пула ROUTER, роздано подзадач: ${t.workerSubtasks}. Токены включают и оркестратора, и воркеров.`
                                : "Задачу вёл оркестратор из пула ROUTER и ответил сам, без подзадач"
                            }
                          >
                            router{t.workerSubtasks ? `·${t.workerSubtasks}` : ""}
                          </span>
                        )}
                        {t.parentTaskId && (
                          <span
                            className="text-[10px] font-medium rounded border border-border text-muted-foreground px-1 py-px leading-none shrink-0"
                            title={`Подзадача от оркестратора ${t.parentTaskId.slice(0, 8)}`}
                          >
                            sub
                          </span>
                        )}
                        <span className="font-mono text-[11px] text-muted-foreground">{t.id.slice(0, 8)}</span>
                        <span
                          className="text-[11px] text-muted-foreground tabular-nums"
                          title={`Поставлена: ${new Date(t.createdAt).toLocaleString("ru")}`}
                        >
                          {fmtCreatedAt(t.createdAt)}
                        </span>
                        {t.provider && (
                          <span className="text-[11px] text-muted-foreground truncate">{t.provider}</span>
                        )}
                        {t.model && (
                          <span
                            className="text-[11px] font-mono text-muted-foreground/80 truncate max-w-[45%]"
                            title={t.model}
                          >
                            {shortModel(t.model)}
                          </span>
                        )}
                        {t.attempt > 0 && ACTIVE_STATUSES.includes(t.status) && (
                          <span className="text-[10px] text-amber-600 dark:text-amber-400">
                            ретрай {t.attempt}
                          </span>
                        )}
                        {t.visionDowngraded && (
                          <ImageOff className="size-3 text-amber-600 dark:text-amber-400" aria-label="vision понижен" />
                        )}
                        {/* §5.4: статус критика — счётчики вердикта либо причина пропуска. */}
                        {t.critic && !t.critic.skipped && !t.critic.failed && (
                          <span
                            className="text-[10px] font-medium rounded bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 px-1 py-px leading-none shrink-0 tabular-nums"
                            title={`Критик-ревью (§5.4): подтверждено ${t.critic.confirmed ?? 0}, отклонено ${t.critic.rejected ?? 0}, добавлено находок ${t.critic.missed ?? 0}`}
                          >
                            критик {t.critic.confirmed ?? 0}/{t.critic.rejected ?? 0}/{t.critic.missed ?? 0}
                          </span>
                        )}
                        {t.critic?.skipped && (
                          <span
                            className="text-[10px] rounded bg-muted text-muted-foreground px-1 py-px leading-none shrink-0"
                            title={`Критик пропущен: ${t.critic.skipped} (§5.4.2 — слабый критик хуже отсутствия критика)`}
                          >
                            критик: {t.critic.skipped}
                          </span>
                        )}
                        {t.critic?.failed && (
                          <span
                            className="text-[10px] rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 px-1 py-px leading-none shrink-0"
                            title="Критик вызван, но гейты вердикта не пройдены — итог солвера отдан без изменений"
                          >
                            критик: сбой
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-foreground truncate mt-0.5">{t.task}</p>
                    </div>
                    <div className="flex items-center gap-3 shrink-0 text-[11px] text-muted-foreground">
                      {t.stepsTotal > 0 && (
                        <span className="flex items-center gap-1">
                          <ListChecks className="size-3" />
                          {t.stepsVerified}/{t.stepsTotal}
                        </span>
                      )}
                      <span className="flex items-center gap-1" title="Длительность выполнения">
                        <Clock className="size-3" />
                        {fmtDuration(t.startedAt, t.finishedAt)}
                      </span>
                      <span>{t.workerTokens.toLocaleString("ru")} ток</span>
                      {ACTIVE_STATUSES.includes(t.status) ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-6 text-muted-foreground hover:text-destructive"
                          onClick={(e) => {
                            e.stopPropagation()
                            void cancelTask(t.id)
                          }}
                          aria-label="Отменить задачу"
                          title="Отменить"
                        >
                          <Ban className="size-3.5" />
                        </Button>
                      ) : (
                        <ChevronRight className="size-4" />
                      )}
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </CardContent>

      <TaskDetailDialog
        taskId={openId}
        onClose={() => setOpenId(null)}
        onCancel={cancelTask}
      />
    </Card>
  )
}

function TaskDetailDialog({
  taskId,
  onClose,
  onCancel,
}: {
  taskId: string | null
  onClose: () => void
  onCancel: (id: string) => Promise<void>
}) {
  // Детали тянем по требованию; активную задачу поллим, чтобы видеть прогресс.
  const { data: task, mutate } = useSWR<TaskDetail>(
    taskId ? `/api/delegate/tasks/${encodeURIComponent(taskId)}` : null,
    fetcher,
    { refreshInterval: 2000 },
  )

  const meta = task ? STATUS_META[task.status] : null
  const isActive = task ? ACTIVE_STATUSES.includes(task.status) : false

  return (
    <Dialog open={taskId !== null} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            Задача
            <span className="font-mono text-sm text-muted-foreground">{taskId?.slice(0, 12)}</span>
            {meta && (
              <Badge variant={meta.variant} className="gap-1">
                {meta.spin && <Loader2 className="size-3 animate-spin" />}
                {meta.label}
              </Badge>
            )}
          </DialogTitle>
          <DialogDescription>{task?.provider ? `Провайдер: ${task.provider}` : "Провайдер не назначен"}</DialogDescription>
        </DialogHeader>

        {!task ? (
          <p className="text-sm text-muted-foreground py-8 text-center">Загрузка деталей…</p>
        ) : (
          // Д69: НАТИВНАЯ прокрутка вместо ScrollArea. Внутри ScrollArea viewport
          // имеет `size-full`, и при гибкой высоте (flex-1) он разворачивался под
          // всё содержимое: clientHeight = scrollHeight, прокрутки нет, ползунка
          // нет, длинный лог диалога обрезался снизу без доступа к остатку
          // (замерено в браузере: 631 видимых из 1004). Починить это в самом
          // ui/scroll-area нельзя — с `absolute inset-0` диалог схлопывался в
          // ноль, потому что высоту ему задаёт как раз содержимое.
          // min-h-0 обязателен: без него flex-элемент не сжимается ниже
          // содержимого и overflow-y не срабатывает.
          <div className="flex-1 min-h-0 overflow-y-auto -mx-2 px-2">
            <div className="flex flex-col gap-4">
              <Section title="Контракт задачи">
                <p className="text-sm text-foreground text-pretty">{task.request.task}</p>
                {task.request.context && (
                  <p className="text-xs text-muted-foreground mt-1.5 text-pretty">
                    <span className="font-medium">Контекст:</span> {task.request.context}
                  </p>
                )}
                {task.request.tools && task.request.tools.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-2">
                    {task.request.tools.map((tool) => (
                      <Badge key={tool} variant="secondary" className="font-mono text-[10px]">
                        {tool}
                      </Badge>
                    ))}
                  </div>
                )}
                <dl className="grid grid-cols-3 gap-2 mt-3 text-xs">
                  <Meta label="поставлена" value={fmtCreatedAt(task.createdAt)} />
                  <Meta label="модель" value={task.model ? shortModel(task.model) : "—"} />
                  <Meta label="итераций" value={String(task.iterations)} />
                  <Meta label="попытка" value={String(task.attempt)} />
                  <Meta label="длительность" value={fmtDuration(task.startedAt, task.finishedAt)} />
                  <Meta label="токены (in/out)" value={`${task.workerTokensIn}/${task.workerTokensOut}`} />
                  <Meta label="режим" value={task.async ? "async" : "sync"} />
                  {/* Д68: как выбиралась пара — сама (пул) или названа оркестратором (direct). */}
                  <Meta label="выбор пары" value={task.direct ? "direct" : "пул"} />
                  <Meta label="токены" value={task.free ? "бесплатные" : "платные"} />
                </dl>
                {task.visionDowngraded && (
                  <p className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1.5 mt-2">
                    <ImageOff className="size-3.5" />
                    Vision-инструменты были подменены заглушками (провайдер без полного зрения).
                  </p>
                )}
                {task.reason && (
                  <p className="text-xs text-destructive flex items-center gap-1.5 mt-2">
                    <XCircle className="size-3.5" />
                    Причина завершения: {REASON_LABEL[task.reason]}
                  </p>
                )}
              </Section>

              {task.effectiveBudget && (
                <Section title="Эффективный бюджет">
                  <p className="text-[11px] text-muted-foreground -mt-0.5 mb-1 flex items-center gap-1.5">
                    <Gauge className="size-3.5" />
                    Лимиты после расширений freeTokens; жёсткий потолок задаёт пул.
                  </p>
                  <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                    <Meta label="итераций" value={String(task.effectiveBudget.maxIterations)} />
                    <Meta label="ретраев" value={String(task.effectiveBudget.maxRetries)} />
                    <Meta label="таймаут" value={fmtMs(task.effectiveBudget.timeoutMs)} />
                    <Meta label="жёсткий" value={fmtMs(task.effectiveBudget.hardTimeoutMs)} />
                  </dl>
                </Section>
              )}

              {(task.bruteAttempts !== null || task.bruteIgnored) && (
                <Section title="Режим brute">
                  {task.bruteIgnored ? (
                    <p className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1.5">
                      <Zap className="size-3.5" />
                      Запрошен, но провайдер не бесплатный — проигнорирован.
                    </p>
                  ) : (
                    <div className="flex items-center gap-2 text-xs">
                      <Badge variant="secondary" className="gap-1">
                        <Zap className="size-3" />
                        {task.bruteAttempts} парал. попыток
                      </Badge>
                      {task.bruteWinner != null && (
                        <Badge variant="default" className="gap-1">
                          <CheckCircle2 className="size-3" />
                          победила №{task.bruteWinner}
                        </Badge>
                      )}
                    </div>
                  )}
                </Section>
              )}

              {task.savedBreakdown && (
                <Section title="Экономия контекста оркестратора">
                  <p className="text-[11px] text-muted-foreground -mt-0.5 mb-1 flex items-center gap-1.5">
                    <PiggyBank className="size-3.5" />
                    Символы результатов инструментов минус символы компактного отчёта (§E).
                  </p>
                  <dl className="grid grid-cols-3 gap-2 text-xs">
                    <Meta
                      label="символы инструментов"
                      value={task.savedBreakdown.toolResultChars.toLocaleString("ru")}
                    />
                    <Meta label="символы отчёта" value={task.savedBreakdown.responseChars.toLocaleString("ru")} />
                    <Meta
                      label="сэкономлено токенов"
                      value={`≈ ${task.savedBreakdown.savedTokens.toLocaleString("ru")}`}
                    />
                  </dl>
                </Section>
              )}

              {task.steps.length > 0 && (
                <Section title="Этапы и верификация">
                  <ul className="flex flex-col gap-1.5">
                    {task.steps.map((s) => {
                      const sm = STEP_META[s.status]
                      return (
                        <li key={s.id} className="flex items-start gap-2 rounded-md bg-muted/40 px-2.5 py-1.5">
                          {s.status === "verified" ? (
                            <CheckCircle2 className="size-3.5 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                          ) : s.status === "failed" ? (
                            <XCircle className="size-3.5 mt-0.5 text-destructive shrink-0" />
                          ) : (
                            <Eye className="size-3.5 mt-0.5 text-muted-foreground shrink-0" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-medium">{s.id}</span>
                              <span className={cn("rounded-full px-1.5 py-0.5 text-[10px]", sm.className)}>
                                {sm.label}
                              </span>
                              {s.weakEvidence && (
                                <span className="text-[10px] text-amber-600 dark:text-amber-400">
                                  слабое доказательство
                                </span>
                              )}
                            </div>
                            {s.evidence && (
                              <p className="text-[11px] text-muted-foreground font-mono break-words mt-0.5">
                                {s.evidence}
                              </p>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </Section>
              )}

              {task.summary && (
                <Section title="Итог">
                  <p className="text-sm text-foreground text-pretty">{task.summary}</p>
                </Section>
              )}

              {Object.keys(task.artifacts).length > 0 && (
                <Section title="Артефакты">
                  <dl className="flex flex-col gap-1.5">
                    {Object.entries(task.artifacts).map(([k, v]) => (
                      <div key={k} className="rounded-md bg-muted/40 px-2.5 py-1.5">
                        <dt className="text-[11px] font-medium text-muted-foreground font-mono">{k}</dt>
                        <dd className="text-xs font-mono break-words">{v}</dd>
                      </div>
                    ))}
                  </dl>
                </Section>
              )}

              {/* ДЕ25: правки файлов идут ПЕРЕД логом — это последствия для рабочего
                  дерева, а не диагностика, и прятать их под длинным логом нельзя. */}
              {task.fileEdits?.length > 0 && (
                <DelegateFileEdits
                  taskId={task.id}
                  edits={task.fileEdits}
                  onRolledBack={() => {
                    void mutate()
                  }}
                />
              )}

              {task.log.length > 0 && (
                <Section title={`Лог диалога воркера (${task.log.length})`}>
                  <ul className="flex flex-col gap-1.5">
                    {task.log.map((entry, i) => {
                      const { kind, className } = classifyLog(entry)
                      const km = kind ? LOG_KIND_META[kind] : null
                      const KindIcon = km?.icon
                      return (
                        <li
                          key={i}
                          className={cn(
                            "rounded-md border border-transparent bg-muted/40 px-2.5 py-1.5",
                            className,
                          )}
                        >
                          <div className="flex items-center gap-2">
                            {km && KindIcon ? (
                              <span className={cn("flex items-center gap-1 text-[10px] font-medium", km.className)}>
                                <KindIcon className="size-3" />
                                {km.label}
                              </span>
                            ) : (
                              <Badge
                                variant="outline"
                                className={cn("text-[10px]", entry.role === "reasoning" && "border-dashed text-muted-foreground")}
                              >
                                {LOG_ROLE_LABELS[entry.role] ?? entry.role}
                              </Badge>
                            )}
                            {entry.tool && (
                              <span className="font-mono text-[10px] text-muted-foreground">{entry.tool}</span>
                            )}
                            <span className="ml-auto font-mono text-[10px] text-muted-foreground/70 shrink-0">
                              {new Date(entry.at).toLocaleTimeString("ru-RU")}
                            </span>
                          </div>
                          <pre className="text-[11px] font-mono whitespace-pre-wrap break-words mt-1 text-foreground/90">
                            {entry.text}
                          </pre>
                          {/* Д69: аргументы tool-вызова — без них по логу не понять,
                              что именно модель просила у инструмента. */}
                          {entry.args && (
                            <pre className="text-[11px] font-mono whitespace-pre-wrap break-words mt-1 rounded bg-background/60 border border-border/60 px-2 py-1 text-muted-foreground">
                              {entry.args}
                            </pre>
                          )}
                          {/* Д69: кадры, реально ушедшие модели (vision). */}
                          {entry.images && entry.images.length > 0 && (
                            <div className="flex flex-wrap gap-2 mt-1.5">
                              {entry.images.map((img, k) => (
                                <a
                                  key={k}
                                  href={`data:${img.mimeType};base64,${img.data}`}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="block"
                                  title="Открыть кадр в полном размере"
                                >
                                  {/* eslint-disable-next-line @next/next/no-img-element -- кадр из base64-лога, не файл проекта */}
                                  <img
                                    src={`data:${img.mimeType};base64,${img.data}`}
                                    alt={`Кадр ${k + 1}, отправленный модели${entry.tool ? ` из ${entry.tool}` : ""}`}
                                    className="max-h-40 rounded border border-border object-contain"
                                  />
                                </a>
                              ))}
                            </div>
                          )}
                          {/* Д69: честная пометка об усечении вместо молчаливого обрыва. */}
                          {entry.fullChars !== undefined && (
                            <p className="text-[10px] text-amber-600 dark:text-amber-400 mt-1">
                              показано {WORKER_LOG_TEXT_MAX.toLocaleString("ru-RU")} из{" "}
                              {entry.fullChars.toLocaleString("ru-RU")} символов
                            </p>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </Section>
              )}
            </div>
          </div>
        )}

        {isActive && task && (
          <div className="flex justify-end border-t border-border pt-3">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void onCancel(task.id)
              }}
            >
              <Ban className="size-3.5" />
              Отменить задачу
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  )
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-muted/40 px-2 py-1.5">
      <dt className="text-[10px] text-muted-foreground">{label}</dt>
      <dd className="text-xs font-medium">{value}</dd>
    </div>
  )
}
