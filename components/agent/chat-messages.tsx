"use client"
import { formatTurnTokenUsage } from "@/lib/mcp-hub/agent/turn-usage"
import { HelpTip } from "../help-tip"
import { MessageDeleteMenu } from "./message-delete-menu"
import type { MessageDeleteMode } from "@/lib/mcp-hub/agent/types"

/**
 * Рендер сообщений чата агента: история + части идущего хода.
 *
 * И история, и стрим сводятся к одному набору примитивов (текст, thinking,
 * tool-карточка, confirm-карточка, заметка), чтобы завершённый ход выглядел
 * ровно как только что отыгранный — без «перескока вёрстки» после done.
 */

import { ToolDetail } from "./tool-detail"
import { useRef, useState } from "react"
import {
  Brain,
  Check,
  ChevronDown,
  CircleHelp,
  ChevronRight,
  FileDiff,
  FileText,
  Loader2,
  Paperclip,
  Pencil,
  RefreshCw,
  TriangleAlert,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { AgentAttachment, AgentMessage, ToolCallRecord } from "@/lib/mcp-hub/agent/types"
import { normalizeAttachments } from "@/lib/mcp-hub/agent/attachments-shared"
import { ImageAttachment } from "./image-attachment"
import { uploadAttachments } from "./upload-attachments"
import { FileChipTooltip } from "./file-chip-tooltip"
import { MessageText } from "./message-text"
import { highlightText } from "./highlight"
import type { StreamPart } from "./use-agent-chat"

/**
 * Метка времени сообщения: сегодняшние — только «ЧЧ:ММ», старые — с датой.
 * Дата опускается сознательно: в живом диалоге она шум, нужна лишь при
 * возврате к старым чатам.
 */
function formatMessageTime(at: number): string {
  const d = new Date(at)
  const now = new Date()
  const time = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })
  const sameDay =
    d.getDate() === now.getDate() && d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear()
  if (sameDay) return time
  return `${d.toLocaleDateString("ru-RU", { day: "numeric", month: "short" })}, ${time}`
}

/** Длительность хода: до минуты — секунды, дальше «М мин С с». */
function formatTurnDuration(ms: number): string {
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec} с`
  return `${Math.floor(sec / 60)} мин ${sec % 60} с`
}

/**
 * Панель плана в стиле панели задач: сворачиваемый заголовок «План: N шагов»
 * и список шагов с маркерами. Шаги выделяются из текста плана по нумерации
 * («1.», «- », «* »); строки вне списка показываются как вводный текст.
 */
export function PlanPanel({
  text,
  onRunPlan,
  highlight,
}: {
  text: string
  onRunPlan?: () => void
  /** Запрос из поиска по чатам: совпадения подсвечиваются в тексте плана. */
  highlight?: string
}) {
  const [open, setOpen] = useState(true)
  // Пустой запрос — hl возвращает текст как есть, ветвление в JSX не нужно.
  const hl = (s: string) => (highlight ? highlightText(s, highlight) : s)
  const lines = text.split("\n")
  const steps: string[] = []
  const intro: string[] = []
  for (const raw of lines) {
    const line = raw.trim()
    const m = line.match(/^(?:\d+[.)]\s+|[-*]\s+)(.+)$/)
    if (m) steps.push(m[1])
    else if (line) intro.push(line)
  }
  return (
    <div className="w-full max-w-[95%] rounded-lg border border-border/60 bg-card">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-sm font-medium hover:bg-muted/40"
        aria-expanded={open}
      >
        {open ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
        <span>{steps.length > 0 ? `План: ${steps.length} шаг${steps.length === 1 ? "" : steps.length < 5 ? "а" : "ов"}` : "План"}</span>
        <span className="ml-auto text-xs font-normal text-muted-foreground">read-only ход</span>
      </button>
      {open && (
        <div className="border-t border-border/60 px-3 py-2">
          {intro.length > 0 && steps.length === 0 && (
            <p className="whitespace-pre-wrap text-sm leading-relaxed">{hl(text)}</p>
          )}
          {intro.length > 0 && steps.length > 0 && (
            <p className="mb-2 text-xs leading-relaxed text-muted-foreground">{hl(intro.join(" "))}</p>
          )}
          {steps.length > 0 && (
            <ol className="flex flex-col gap-1.5">
              {steps.map((s, i) => (
                <li key={i} className="flex items-start gap-2 text-sm leading-relaxed">
                  <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-border text-[10px] tabular-nums text-muted-foreground">
                    {i + 1}
                  </span>
                  <span>{hl(s)}</span>
                </li>
              ))}
            </ol>
          )}
          {onRunPlan && (
            <div className="mt-3">
              <Button size="sm" onClick={onRunPlan}>
                Выполнить план
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** Свёрнутый блок «размышлений» модели. */
export function ThinkingBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    // Как у tool-строк: рамка и фон только в раскрытом виде, свёрнутый блок —
    // тихая строка, не похожая на пузырь сообщения.
    <div className={open ? "rounded-md border border-border/60 bg-muted/30" : undefined}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <Brain className="h-3.5 w-3.5" />
        <span>Размышления</span>
      </button>
      {open && (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap border-t border-border/60 px-3 py-2 font-mono text-xs leading-relaxed text-muted-foreground">
          {text}
        </pre>
      )}
    </div>
  )
}

/** Карточка вызова инструмента (идущего или завершённого). */
export function ToolCallCard(props: {
  detailsUrl?: string
  name: string
  args: string
  status: "running" | "ok" | "error"
  result?: string
  durationMs?: number
  fileDiff?: string
  /** Скриншоты из результата инструмента — показываются прямо в карточке. */
  images?: Array<{ mimeType: string; data: string; url?: string }>
  /** Путь зрения: self — модель видела сама, delegated — vision-пул, dropped — не распознано. */
  visionPath?: "self" | "delegated" | "dropped"
  visionModel?: string
}) {
  const [open, setOpen] = useState(false)
  const { name, args, status, result, durationMs, fileDiff, images, visionPath, visionModel } = props
  const visionLabel =
    visionPath === "self"
      ? "модель видела сама"
      : visionPath === "delegated"
        ? `распознано: ${visionModel ?? "vision-пул"}`
        : visionPath === "dropped"
          ? "изображение не распознано"
          : null
  return (
    // «Тихая» строка без карточки: карточка с рамкой и заливкой у каждого
    // tool-вызова делала их неотличимыми от серых пузырей пользователя (bg-card
    // теперь именно у них). Рамка и фон появляются только в раскрытом виде,
    // приглушённый текст — служебный лог не должен спорить с репликами.
    <div className={open ? "rounded-md border border-border/60 bg-muted/30" : undefined}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="group/tool flex w-full items-center gap-2 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
      >
        {status === "running" ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : status === "ok" ? (
          <Check className="h-3.5 w-3.5 text-success" />
        ) : (
          <TriangleAlert className="h-3.5 w-3.5 text-destructive" />
        )}
        <span className="truncate font-mono">{name}</span>
        {typeof durationMs === "number" && durationMs > 0 && <span className="opacity-60">{formatMs(durationMs)}</span>}
        {fileDiff && <FileDiff className="h-3.5 w-3.5" aria-label="есть дифф" />}
        {visionLabel && (
          <span className="rounded bg-muted/60 px-1.5 py-0.5 text-[10px] leading-none">{visionLabel}</span>
        )}
        <span className="ml-auto opacity-0 transition-opacity group-hover/tool:opacity-100">
          {open ? "свернуть" : "детали"}
        </span>
        {open && <ChevronDown className="h-3.5 w-3.5" />}
      </button>
      {open && props.detailsUrl ? <ToolDetail url={props.detailsUrl} /> : open && (
        <div className="space-y-2 border-t border-border/60 px-3 py-2">
          <div>
            <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">Аргументы</div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2 font-mono text-xs">{prettyJson(args)}</pre>
          </div>
          {result !== undefined && result !== "" && (
            <div>
              <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">Результат</div>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2 font-mono text-xs">{result}</pre>
            </div>
          )}
          {fileDiff && (
            <div>
              <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">Изменения файла</div>
              <DiffView text={fileDiff} />
            </div>
          )}
        </div>
      )}
      {/* Скриншоты видны в ленте СРАЗУ, без раскрытия деталей — по требованию:
          спрятанные за кликом «детали» они оставались незамеченными. */}
      {images && images.length > 0 && (
        <div className="px-2 pb-1.5 pt-0.5">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">
            Скриншот{images.length > 1 ? "ы" : ""}
            {visionLabel ? ` · ${visionLabel}` : ""}
          </div>
          <div className="flex flex-col items-start gap-2">
            {images.map((img, i) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={`img-${i}-${img.data.slice(0, 12)}`}
                src={img.url ?? `data:${img.mimeType};base64,${img.data}`}
                loading="lazy"
                decoding="async"
                alt={`скриншот ${i + 1} из результата инструмента ${name}`}
                className="max-h-80 w-auto max-w-full rounded object-contain"
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** Подсветка диффа: + зелёным, − красным. */
export function DiffView({ text }: { text: string }) {
  return (
    <pre className="max-h-56 overflow-auto rounded bg-muted/40 p-2 font-mono text-xs leading-relaxed">
      {text.split("\n").map((line, i) => (
        <div
          key={`${i}-${line.slice(0, 8)}`}
          className={cn(
            line.startsWith("+") && "text-success",
            line.startsWith("-") && "text-destructive",
            line.startsWith("@@") && "text-muted-foreground",
          )}
        >
          {line || " "}
        </div>
      ))}
    </pre>
  )
}

/** Карточка запроса подтверждения с кнопками. */
export function ConfirmCard(props: {
  toolName: string
  args: string
  diffPreview?: string
  onAnswer: (approved: boolean, alwaysAllow?: boolean) => void
  /**
   * Историческая карточка (уже отвеченная) рендерится без кнопок; сам ответ
   * показывает следующее сообщение confirm-answer, дублировать его тут нельзя.
   */
  resolved?: boolean
}) {
  const { toolName, args, diffPreview, onAnswer, resolved } = props
  return (
    <div className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
      <div className="mb-2 flex items-center gap-2 text-xs font-medium">
        <TriangleAlert className="h-4 w-4 text-amber-500" />
        <span>Агент просит разрешение: </span>
        <code className="rounded bg-muted/50 px-1 font-mono">{toolName}</code>
      </div>
      <pre className="mb-2 max-h-32 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2 font-mono text-xs">{prettyJson(args)}</pre>
      {diffPreview && (
        <div className="mb-2">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">Файл уже менялся в этом ходе</div>
          <DiffView text={diffPreview} />
        </div>
      )}
      {resolved ? (
        <div className="text-xs text-muted-foreground">Ответ дан — см. ниже</div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => onAnswer(true)}>
            Разрешить
          </Button>
          <Button size="sm" variant="outline" onClick={() => onAnswer(true, true)}>
            Разрешить все такие
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onAnswer(false)}>
            Отклонить
          </Button>
        </div>
      )}
    </div>
  )
}

/** Карточка вопроса агента (ask_user): варианты ответа + свой текст. */
export function QuestionCard(props: {
  question: string
  options: string[]
  onAnswer: (answer: string) => void
  /** Историческая карточка (уже отвеченная) — без кнопок; ответ показывает следующее сообщение. */
  resolved?: boolean
}) {
  const { question, options, onAnswer, resolved } = props
  const [custom, setCustom] = useState("")
  const submitCustom = () => {
    const t = custom.trim()
    if (t) onAnswer(t)
  }
  return (
    <div className="rounded-md border border-sky-500/40 bg-sky-500/5 p-3">
      <div className="mb-2 flex items-start gap-2 text-sm">
        <CircleHelp className="mt-0.5 h-4 w-4 shrink-0 text-sky-500" />
        <span className="font-medium leading-relaxed">{question}</span>
      </div>
      {resolved ? (
        <div className="text-xs text-muted-foreground">Ответ дан — см. ниже</div>
      ) : (
        <div className="space-y-2">
          {options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {options.map((o) => (
                <Button key={o} size="sm" variant="outline" onClick={() => onAnswer(o)}>
                  {o}
                </Button>
              ))}
            </div>
          )}
          <div className="flex items-center gap-2">
            <input
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault()
                  submitCustom()
                }
              }}
              placeholder="Свой ответ…"
              className="h-8 min-w-0 flex-1 rounded-md border border-border/60 bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring"
              aria-label="свой ответ на вопрос агента"
            />
            <Button size="sm" disabled={!custom.trim()} onClick={submitCustom}>
              Ответить
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Одно сообщение истории. */
export function HistoryMessage({
  msg,
  notes,
  chatId,
  highlight,
  onConfirm,
  onAnswerQuestion,
  isPending,
  onRunPlan,
  onDelete,
  onEdit,
  onRegenerate,
}: {
  msg: AgentMessage
  /**
   * Заметки хода (system-note), предшествовавшие этому сообщению ассистента:
   * сливаются с вызовами инструментов по таймстампам, восстанавливая реальную
   * хронологию (заметки пишутся в момент события, а сообщение ассистента со
   * всеми вызовами — в конце хода).
   */
  notes?: Array<{ text: string; at: number }>
  chatId: string
  /** Запрос из поиска по чатам: совпадения подсвечиваются в тексте сообщения. */
  highlight?: string
  onConfirm?: (callId: string, approved: boolean, alwaysAllow?: boolean) => void
  /** Ответ на вопрос ask_user (карточка question-request). */
  onAnswerQuestion?: (callId: string, answer: string) => void
  /** confirm-request/question-request ждёт ответа прямо сейчас (ход приостановлен). */
  isPending?: boolean
  onRunPlan?: () => void
  /** Удалить текущее сообщение или выбранный диапазон. */
  onDelete?: (mode: MessageDeleteMode) => void
  /** Сохранить правку: текст + имена оставленных вложений + новые вложения. */
  onEdit?: (text: string, keepAttachments: string[], addAttachments: AgentAttachment[]) => void
  /** Перегенерировать этот ответ ассистента (обрезка хода + повтор). */
  onRegenerate?: () => void
}) {
  // Состояние правки объявлено до switch: хуки не могут жить внутри веток.
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [removed, setRemoved] = useState<string[]>([])
  // Новые вложения правки: уже загружены в uploads чата, в сообщение попадут
  // только при «Сохранить» (отмена просто бросает файлы — они дёшевы и
  // удаляются вместе с чатом, как и вложения удалённых сообщений).
  const [added, setAdded] = useState<AgentAttachment[]>([])
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const editFileRef = useRef<HTMLInputElement>(null)

  switch (msg.role) {
    case "user": {
      const attachments = normalizeAttachments(msg)
      const kept = attachments.filter((a) => !removed.includes(a.name))
      const startEdit = () => {
        setDraft(msg.text)
        setRemoved([])
        setAdded([])
        setUploadError(null)
        setEditing(true)
      }
      const saveEdit = () => {
        setEditing(false)
        onEdit?.(draft.trim(), kept.map((a) => a.name), added)
      }
      const uploadToEdit = async (files: FileList | null) => {
        if (!files?.length) return
        setUploading(true)
        setUploadError(null)
        try {
          // Тот же пайплайн, что у композера: сжатие картинок + upload-роут.
          const fresh = await uploadAttachments(chatId, files, setUploadError)
          if (fresh.length) setAdded((p) => [...p, ...fresh])
        } finally {
          setUploading(false)
          if (editFileRef.current) editFileRef.current.value = ""
        }
      }
      // Чип вложения в редакторе: и старые (kept), и новые (added) рисуются
      // одинаково — картинки тем же ImageAttachment (наведение — инфо,
      // клик — предпросмотр), файлы чипом с крестиком.
      const editChip = (a: AgentAttachment, remove: () => void) => (
        <div key={a.name} className="flex items-center justify-end gap-2">
          {a.kind === "image" ? (
            <ImageAttachment
              attachment={a}
              src={`/api/agent/chats/${chatId}/upload?name=${encodeURIComponent(a.name)}`}
              onRemove={remove}
              thumbClassName="max-h-32 rounded-md border border-border/60 object-contain"
            />
          ) : (
            <div className="group relative flex w-fit items-center gap-2 rounded-md border border-border/60 bg-secondary px-2 py-1.5">
              <FileChipTooltip attachment={a} />
              <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="max-w-48 truncate font-mono text-xs">{a.displayName}</span>
              <button
                type="button"
                onClick={remove}
                className="absolute -right-1.5 -top-1.5 rounded-full bg-destructive p-0.5 text-destructive-foreground"
                aria-label={`убрать ${a.displayName}`}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
      )
      if (editing) {
        return (
          <div className="-mr-2 ml-auto w-full max-w-[85%] space-y-2 rounded-lg border border-border/60 bg-card p-2">
            {kept.map((a) => editChip(a, () => setRemoved((r) => [...r, a.name])))}
            {added.map((a) => editChip(a, () => setAdded((p) => p.filter((x) => x.name !== a.name))))}
            {uploadError && <p className="text-xs text-destructive">{uploadError}</p>}
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={Math.min(10, Math.max(2, draft.split("\n").length))}
              className="w-full resize-y rounded-md border border-border/60 bg-background p-2 text-sm leading-relaxed outline-none focus:ring-1 focus:ring-ring"
              aria-label="текст сообщения"
            />
            <div className="flex items-center justify-end gap-2">
              <input
                ref={editFileRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => void uploadToEdit(e.target.files)}
              />
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-foreground"
                disabled={uploading}
                onClick={() => editFileRef.current?.click()}
                aria-label="прикрепить файл к правке"
              >
                {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Paperclip className="h-4 w-4" />}
              </Button>
              <p className="mr-auto text-[10px] leading-tight text-muted-foreground">
                Сохранение удалит все сообщения ниже и перегенерирует ответ
              </p>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Отмена
              </Button>
              <Button
                size="sm"
                onClick={saveEdit}
                disabled={uploading || (!draft.trim() && kept.length === 0 && added.length === 0)}
              >
                Сохранить
              </Button>
            </div>
          </div>
        )
      }
      return (
        // -mr-2 компенсирует ширину скроллбара (8px) ленты сообщений: без
        // него правый зазор у пузыря визуально больше левого зазора тёмных
        // блоков. Лента резервирует желоб (scrollbar-gutter:stable в
        // agent-workspace), поэтому сдвиг верен и когда скроллбара нет —
        // пузырь занимает пустой желоб, зазор одинаковый в обоих случаях.
        // group/msg — кнопки правки/удаления проявляются при наведении.
        <div className="group/msg -mr-2 ml-auto max-w-[85%] space-y-2">
          <div className="flex items-center justify-end gap-1 px-1 font-mono text-[10px] leading-none text-muted-foreground">
            {(onEdit || onDelete) && (
              <span className="flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100">
                {onEdit && (
                  <button
                    type="button"
                    onClick={startEdit}
                    className="rounded p-0.5 hover:bg-muted hover:text-foreground"
                    aria-label="редактировать сообщение"
                    title="редактировать (удалит сообщения ниже)"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
                {onDelete && <MessageDeleteMenu onDelete={onDelete} />}
              </span>
            )}
            <span>{formatMessageTime(msg.at)}</span>
          </div>
          {/* Вложения — ВНУТРИ пузыря сообщения, а не отдельными плашками
              над ним: иначе чип читается как самостоятельное сообщение, и
              даже непонятно, к какому тексту приложен файл (живой пример —
              PDF над вопросом выглядел отправленным «раньше и отдельно»).
              normalizeAttachments поднимает старое поле images до вложений,
              поэтому чаты, записанные до этого формата, тоже рисуются. */}
          {/* Тёмно-серый пузырь (bg-card, как раньше у ответов модели):
              заливка primary в тёмной теме резала глаз белым пятном. */}
          {(msg.text || attachments.length > 0) && (
            <div className="rounded-lg border border-border/60 bg-card px-3 py-2 text-sm">
              {attachments.length > 0 && (
                <div className={`flex flex-col items-end gap-1.5 ${msg.text ? "mb-2 border-b border-border/60 pb-2" : ""}`}>
                  {attachments.map((a) =>
                    a.kind === "image" ? (
                      // Тот же компонент, что в композере: наведение — инфо
                      // о файле, клик — предпросмотр. Без onRemove: из
                      // отправленного сообщения вложение не убирают.
                      <ImageAttachment
                        key={a.name}
                        attachment={a}
                        src={`/api/agent/chats/${chatId}/upload?name=${encodeURIComponent(a.name)}`}
                        thumbClassName="max-h-64 rounded-md border border-border/60 object-contain"
                      />
                    ) : (
                      <a
                        key={a.name}
                        href={`/api/agent/chats/${chatId}/upload?name=${encodeURIComponent(a.name)}`}
                        target="_blank"
                        rel="noreferrer"
                        className="group relative flex w-fit items-center gap-2 rounded-md border border-border/60 bg-secondary px-2 py-1.5 transition-colors hover:bg-secondary/70"
                      >
                        <FileChipTooltip attachment={a} />
                        <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="max-w-48 truncate font-mono text-xs">{a.displayName}</span>
                      </a>
                    ),
                  )}
                </div>
              )}
              {msg.text && (
                <p className="whitespace-pre-wrap leading-relaxed">
                  {highlight ? highlightText(msg.text, highlight) : msg.text}
                </p>
              )}
            </div>
          )}
        </div>
      )
    }
    case "assistant": {
      // Хронология хода: вызовы инструментов и заметки сливаются по времени.
      // У старых записей нет at — они идут первыми (at: 0), заметки после,
      // т.е. порядок совпадает с прежним поведением. sort стабильный, поэтому
      // элементы с равным at сохраняют взаимный порядок источника.
      const timeline: Array<
        { kind: "tool"; at: number; tc: ToolCallRecord } | { kind: "note"; at: number; text: string }
      > = [
        ...(msg.toolCalls ?? []).map((tc: ToolCallRecord) => ({ kind: "tool" as const, at: tc.at ?? 0, tc })),
        ...(notes ?? []).map((n) => ({ kind: "note" as const, at: n.at, text: n.text })),
      ].sort((a, b) => a.at - b.at)
      return (
        <div className="group/msg max-w-[95%] space-y-2">
          {msg.thinking && <ThinkingBlock text={msg.thinking} />}
          {timeline.map((item, ti) =>
            item.kind === "note" ? (
              <div key={`note-${item.at}-${ti}`} className="px-1 text-xs text-muted-foreground">
                {highlight ? highlightText(item.text, highlight) : item.text}
              </div>
            ) : (
            <ToolCallCard
              key={item.tc.callId}
              detailsUrl={item.tc.detailsUrl}
              name={item.tc.name}
              args={item.tc.args}
              status={item.tc.isError ? "error" : "ok"}
              result={item.tc.result}
              durationMs={item.tc.durationMs}
              fileDiff={item.tc.fileDiff}
              images={item.tc.images}
              visionPath={item.tc.visionPath}
              visionModel={item.tc.visionModel}
            />
            ),
          )}
          {(msg.text || onDelete) && (
            <div className="group/msg">
              <div className="mb-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 px-1 font-mono text-[10px] leading-relaxed text-muted-foreground">
                {msg.model && <span>{msg.model}</span>}
                {msg.turnDurationMs != null && <span>за {formatTurnDuration(msg.turnDurationMs)}</span>}
                <span className="inline-flex items-center">{formatTurnTokenUsage(msg.tokenUsage)}<HelpTip label="О расходе токенов ответа">Вход включает контекст, инструкции и результаты инструментов, а не только текст вопроса. Суммируются прямые вызовы агента и его вспомогательные запросы внутри этого хода. Отдельные delegate-задачи и подготовка вне хода сюда не входят. {msg.tokenUsage ? `Учтено вызовов: ${msg.tokenUsage.requests}. ` : "Для старого сообщения расход не сохранён. "}Знак ≈ означает оценку; ≥ — известную часть при неполных данных. Это не денежная стоимость и не процент тарифного лимита.</HelpTip></span>
                <span className="ml-auto">{formatMessageTime(msg.at)}</span>
                {onDelete && <span className="opacity-0 transition-opacity focus-within:opacity-100 group-hover/msg:opacity-100"><MessageDeleteMenu onDelete={onDelete} /></span>}
                {onRegenerate && (
                  <button
                    type="button"
                    onClick={onRegenerate}
                    className="rounded p-0.5 opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover/msg:opacity-100"
                    aria-label="перегенерировать ответ"
                    title="перегенерировать ответ"
                  >
                    <RefreshCw className="h-3 w-3" />
                  </button>
                )}
              </div>
              {/* Ответ модели — просто текст на фоне ленты, без пузыря:
                  пузырь остаётся только у сообщений пользователя, так
                  роли различаются с одного взгляда (как в других агентах). */}
            <div className="px-1 text-sm">
              <MessageText text={msg.text} highlight={highlight} />
              {msg.stopped && <p className="mt-1 text-xs text-muted-foreground">— остановлено пользователем</p>}
            </div>
            </div>
          )}
        </div>
      )
    }
    case "plan":
      return <div className="group/msg space-y-1"><div className="flex items-center justify-between px-1 text-[10px] text-muted-foreground"><span>{formatTurnTokenUsage(msg.tokenUsage)}</span>{onDelete && <span className="opacity-0 focus-within:opacity-100 group-hover/msg:opacity-100"><MessageDeleteMenu onDelete={onDelete} /></span>}</div><PlanPanel text={msg.text} onRunPlan={onRunPlan} highlight={highlight} /></div>
    case "confirm-request":
      return (
        <div className="max-w-[95%]">
          <ConfirmCard
            toolName={msg.toolName}
            args={msg.args}
            diffPreview={msg.diffPreview}
            onAnswer={(approved, always) => onConfirm?.(msg.callId, approved, always)}
            resolved={!isPending}
          />
        </div>
      )
    case "question-request":
      return (
        <div className="max-w-[95%]">
          <QuestionCard
            question={msg.question}
            options={msg.options}
            onAnswer={(answer) => onAnswerQuestion?.(msg.callId, answer)}
            resolved={!isPending}
          />
        </div>
      )
    case "question-answer":
      return (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CircleHelp className="h-3.5 w-3.5 shrink-0 text-sky-500" />
          <span className="min-w-0 truncate">
            {msg.auto ? "Автоответ (режим «Добиваться окончания»): " : "Ответ: "}
            {highlight ? highlightText(msg.answer, highlight) : msg.answer}
          </span>
        </div>
      )
    case "confirm-answer":
      return (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {msg.approved ? <Check className="h-3.5 w-3.5 text-success" /> : <X className="h-3.5 w-3.5 text-destructive" />}
          {msg.approved ? (msg.alwaysAllow ? "Разрешено (все такие)" : "Разрешено") : "Отклонено"}
        </div>
      )
    case "system-note":
      // По левому краю, как весь контент ассистента: центрированные заметки
      // создавали разнобой выравниваний в ленте (по требованию 13.08.2026).
      return (
        <div className="px-1 text-xs text-muted-foreground">
          {highlight ? highlightText(msg.text, highlight) : msg.text}
        </div>
      )
    default:
      return null
  }
}

/** Часть идущего хода (стрим). */
export function StreamPartView({
  part,
  onConfirm,
  onAnswerQuestion,
}: {
  part: StreamPart
  onConfirm: (callId: string, approved: boolean, alwaysAllow?: boolean) => void
  onAnswerQuestion?: (callId: string, answer: string) => void
}) {
  switch (part.kind) {
    case "text":
      // Без пузыря — как готовый ответ: стрим не должен «перекрашиваться»
      // при завершении хода. Код-блоки подсвечиваются уже во время печати
      // (незакрытый ``` считается кодом до конца текста).
      return (
        <div className="max-w-[95%] px-1 text-sm">
          <MessageText text={part.text} />
        </div>
      )
    case "thinking":
      return (
        <div className="max-w-[95%]">
          <ThinkingBlock text={part.text} />
        </div>
      )
    case "tool":
      return (
        <div className="max-w-[95%]">
          <ToolCallCard
            name={part.name}
            args={part.args}
            status={part.status}
            result={part.result}
            durationMs={part.durationMs}
            fileDiff={part.fileDiff}
            images={part.images}
            visionPath={part.visionPath}
            visionModel={part.visionModel}
          />
        </div>
      )
    case "confirm":
      return (
        <div className="max-w-[95%]">
          <ConfirmCard
            toolName={part.toolName}
            args={part.args}
            diffPreview={part.diffPreview}
            onAnswer={(approved, always) => onConfirm(part.callId, approved, always)}
          />
        </div>
      )
    case "question":
      return (
        <div className="max-w-[95%]">
          <QuestionCard
            question={part.question}
            options={part.options}
            onAnswer={(answer) => onAnswerQuestion?.(part.callId, answer)}
          />
        </div>
      )
    case "note":
      // По левому краю — единое выравнивание с остальным контентом ассистента.
      return <div className="px-1 text-xs text-muted-foreground">{part.text}</div>
    default:
      return null
  }
}

function prettyJson(s: string): string {
  try {
    return JSON.stringify(JSON.parse(s), null, 1)
  } catch {
    return s
  }
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}мс`
  return `${(ms / 1000).toFixed(1)}с`
}
