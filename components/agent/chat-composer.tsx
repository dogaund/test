"use client"
import { ChatGptQuota } from "./chatgpt-quota"
import { TokenEconomyControl } from "./token-economy-control"
import { RequestEditor } from "./request-editor"
import type { RequestSelection } from "@/lib/mcp-hub/agent/request-preview"

/**
 * Поле ввода чата: текст, вложения (картинки и файлы), тумблер «План»,
 * отправка/стоп. Enter отправляет (с учётом CJK-композиции), Shift+Enter —
 * перенос строки.
 *
 * У input нет accept: тип определяет сервер по содержимому файла, а не по
 * расширению, поэтому сужать выбор в диалоге незачем — понятный отказ с
 * причиной приходит из ответа загрузки.
 *
 * Если среди вложений есть картинка, а выбранная модель не умеет vision, отправка
 * блокируется здесь же: движок всё равно откажет, но лучше сказать об этом до
 * отправки, чем после.
 */

import { useEffect, useRef, useState } from "react"
import { FileText, Loader2, Paperclip, Send, Square, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { ImageAttachment } from "./image-attachment"
import { ModelSelector } from "./model-selector"
import { uploadAttachments } from "./upload-attachments"
import { FileChipTooltip } from "./file-chip-tooltip"
import type { AgentAttachment } from "@/lib/mcp-hub/agent/types"

/** Человекочитаемый размер для чипа вложения. */
function formatBytes(bytes: number): string {
  if (!bytes) return ""
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`
}

const composerDrafts = new Map<string, {text: string; attachments: AgentAttachment[]}>()

export function ChatComposer({
  chatId,
  contextRevision,
  projectId,
  model,
  onModelChange,
  reasoningEffort,
  onEffortChange,
  disabled,
  streaming,
  stopping = false,
  planMode,
  onPlanModeChange,
  persistMode,
  onPersistModeChange,
  onSend,
  onStop,
}: {
  chatId: string
  contextRevision?: number
  projectId: string | null
  /** Пин модели чата («providerId/modelId») или null = auto. */
  model: string | null
  onModelChange: (model: string | null) => void
  reasoningEffort?: string | number | null
  onEffortChange?: (value: string | number | null) => void
  disabled?: boolean
  streaming: boolean
  stopping?: boolean
  planMode: boolean
  onPlanModeChange: (v: boolean) => void
  /** Режим «Добиваться окончания»: автопроверка завершённости + автоответы на вопросы. */
  persistMode: boolean
  onPersistModeChange: (v: boolean) => void
  onSend: (text: string, attachments: AgentAttachment[], selection?: RequestSelection, onAccepted?: () => void) => void
  onStop: () => void
}) {
  const [previewReset, setPreviewReset] = useState(0)
  const [previewBlocked, setPreviewBlocked] = useState(false)
  const [selection, setSelection] = useState<RequestSelection | undefined>()
  const [text, setText] = useState(composerDrafts.get(chatId)?.text ?? "")
  const [attachments, setAttachments] = useState<AgentAttachment[]>(composerDrafts.get(chatId)?.attachments ?? [])
  useEffect(() => {
    composerDrafts.delete(chatId); composerDrafts.set(chatId, {text,attachments})
    if(composerDrafts.size>10)composerDrafts.delete(composerDrafts.keys().next().value!)
  },[chatId,text,attachments])
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  /** vision запинённой модели; null — auto или ещё не знаем. */
  const [modelVision, setModelVision] = useState<"none" | "weak" | "full" | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const hasImages = selection ? selection.edits.some(e => e.id.startsWith("i") && e.enabled) : attachments.some((a) => a.kind === "image")
  // Блокируем только явный пин без vision: в auto ротация сама возьмёт
  // vision-модель, а «weak» пользователь выбрал осознанно.
  const visionBlocked = hasImages && model !== null && modelVision === "none"
  const canSend = !previewBlocked && !disabled && !streaming && !uploading && !visionBlocked && (text.trim().length > 0 || attachments.length > 0)

  const submit = () => {
    if (!canSend) return
    onSend(text.trim(), attachments, selection, () => {
      setText(""); setAttachments([]); setSelection(undefined); setPreviewReset(n => n + 1)
    })
  }

  const upload = async (files: FileList | null) => {
    if (!files?.length) return
    setUploading(true)
    setUploadError(null)
    try {
      // Сжатие картинок и обработка сетевых ошибок — в общем хелпере,
      // одном на композер и инлайн-редактор сообщения.
      const added = await uploadAttachments(chatId, files, setUploadError)
      if (added.length) setAttachments((p) => [...p, ...added])
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ""
    }
  }

  const remove = (name: string) => setAttachments((p) => p.filter((a) => a.name !== name))

  return (
    <div className="border-t border-border/60 bg-background p-3">
      <RequestEditor contextRevision={contextRevision} toolbarExtra={<ChatGptQuota model={model} projectId={projectId} streaming={streaming} />} chatId={chatId} text={text} attachments={attachments} planMode={planMode} model={model} reasoningEffort={reasoningEffort} resetKey={previewReset} canSend={canSend} onSend={submit} streaming={streaming} modelControls={projectId ? <ModelSelector projectId={projectId} value={model} disabled={streaming || disabled} onChange={onModelChange} reasoningEffort={reasoningEffort} onEffortChange={onEffortChange} requireVision={hasImages} /> : undefined} onTextChange={setText} onChange={setSelection} onBlocked={setPreviewBlocked} />
      {attachments.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {attachments.map((a) =>
            a.kind === "image" ? (
              <ImageAttachment
                key={a.name}
                attachment={a}
                src={`/api/agent/chats/${chatId}/upload?name=${encodeURIComponent(a.name)}`}
                onRemove={() => remove(a.name)}
              />
            ) : (
              <div
                key={a.name}
                className="group relative flex items-center gap-2 rounded-md border border-border/60 bg-secondary px-2 py-1.5"
              >
                <FileChipTooltip attachment={a} />
                <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <p className="max-w-40 truncate font-mono text-xs">{a.displayName}</p>
                  <p className="font-mono text-[10px] text-muted-foreground">
                    {a.origin === "cp1251" ? "windows-1251 → utf-8" : a.origin === "pdf-text" ? "текст из PDF" : formatBytes(a.bytes)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => remove(a.name)}
                  className="shrink-0 rounded-sm text-muted-foreground transition-colors hover:text-destructive"
                  aria-label={`убрать ${a.displayName}`}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ),
          )}
        </div>
      )}
      {uploadError && <p className="mb-2 text-xs text-destructive">{uploadError}</p>}
      {visionBlocked && (
        <p className="mb-2 text-xs text-destructive">
          {`Модель ${model} не умеет смотреть картинки. Уберите изображение, выберите vision-модель или переключитесь на auto.`}
        </p>
      )}
      {/* Единая карточка-композер: поле и панель инструментов внутри одной
          рамки — раньше скрепка, поле, кнопка и строка настроек были четырьмя
          разнородными элементами и «плясали» по вертикали. focus-within
          подсвечивает всю карточку как одно поле ввода. */}
      <div className="rounded-xl border border-border/60 bg-secondary/30 transition-colors focus-within:border-ring/50">
        <input
          ref={fileRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => void upload(e.target.files)}
        />
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault()
              submit()
            }
          }}
          placeholder={streaming ? "Агент работает…" : "Сообщение агенту…"}
          disabled={disabled}
          rows={2}
          className="min-h-[3rem] resize-none border-0 bg-transparent px-3 pt-3 pb-1 shadow-none focus-visible:ring-0"
        />
        <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
            disabled={disabled || uploading}
            onClick={() => fileRef.current?.click()}
            aria-label="прикрепить файл"
          >
            {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Paperclip className="h-4 w-4" />}
          </Button>
          <button
            type="button"
            onClick={() => !streaming && onPlanModeChange(!planMode)}
            disabled={streaming}
            title="Режим плана — агент только читает и предлагает план"
            className={`flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs transition-colors disabled:opacity-50 ${
              planMode
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-secondary hover:text-foreground"
            }`}
            aria-pressed={planMode}
          >
            <Switch
              checked={planMode}
              disabled={streaming}
              className="pointer-events-none h-4 w-7 [&>span]:h-3 [&>span]:w-3"
              tabIndex={-1}
              aria-hidden
            />
            План
          </button>
          <TokenEconomyControl chatId={chatId} />
          {/* «Добиваться окончания» независим от плана и НЕ блокируется во
              время работы модели: сервер читает режим живьём в идущем ходе,
              так что переключение действует немедленно. */}
          <button
            type="button"
            onClick={() => onPersistModeChange(!persistMode)}
            title="Добиваться окончания — после ответа агент сам проверяет, всё ли сделано, а на вопросы отвечает «реши сама». Можно переключать прямо во время работы"
            className={`flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs transition-colors ${
              persistMode
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-secondary hover:text-foreground"
            }`}
            aria-pressed={persistMode}
          >
            <Switch
              checked={persistMode}
              className="pointer-events-none h-4 w-7 [&>span]:h-3 [&>span]:w-3"
              tabIndex={-1}
              aria-hidden
            />
            <span className="hidden sm:inline">Добиваться окончания</span>
            <span className="sm:hidden">Добиваться</span>
          </button>
          <div className="ml-auto flex max-w-full min-w-0 items-center gap-1.5">
            {projectId && (
              <ModelSelector
                projectId={projectId}
                value={model}
                disabled={streaming || disabled}
                onChange={onModelChange}
                reasoningEffort={reasoningEffort}
                onEffortChange={onEffortChange}
                requireVision={hasImages}
                onVisionChange={setModelVision}
              />
            )}
            {streaming ? (
              <Button
                type="button"
                variant="destructive"
                size="icon"
                className="h-8 w-8 shrink-0"
                onClick={onStop}
                disabled={stopping}
                aria-label={stopping ? "останавливается" : "остановить"}
                title={stopping ? "Сервер подтверждает остановку…" : "Остановить ход"}
                aria-busy={stopping}
              >
                {stopping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Square className="h-4 w-4" />}
              </Button>
            ) : (
              <Button
                type="button"
                size="icon"
                className="h-8 w-8 shrink-0"
                disabled={!canSend}
                onClick={submit}
                aria-label="отправить"
              >
                <Send className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
