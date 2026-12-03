"use client"
import {RequestStepReview} from "./request-step-review"
import type { RequestSelection } from "@/lib/mcp-hub/agent/request-preview"

/**
 * Вкладка Coding Agent: сайдбар проектов/чатов + окно чата.
 *
 * Выбор проекта и чата хранится в состоянии компонента и зеркалится в
 * localStorage (не критичные данные — только удобство возврата к месту).
 * Сама история чатов — на сервере в .mcp-hub/agent/.
 */

import type React from "react"
import { visibleInterval } from "@/hooks/visible-interval"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ArrowDown, Bot, Check, Copy, Globe, Loader2, PanelLeftClose, PanelLeftOpen } from "lucide-react"
import { formatChatAsText } from "./chat-export"
import useSWR from "swr"
import { Button } from "@/components/ui/button"
import type { AgentAttachment, AgentProject } from "@/lib/mcp-hub/agent/types"
import { ProjectSidebar } from "./project-sidebar"
import { BrowserPanel } from "./browser-panel"
import { useBooleanUiPreference, useJsonUiPreference } from "@/hooks/use-ui-preference"
import { PANEL_OPEN_EVENT } from "@/lib/mcp-hub/defaults/playwright-panel"
import { ProjectSettingsDialog } from "./project-settings-dialog"
import { ChatComposer } from "./chat-composer"
import { HistoryMessage, StreamPartView } from "./chat-messages"
import { chatTranscript } from "./chat-transcript"
import { HistorySummaries } from "./history-summaries"
import { highlightText } from "./highlight"
import { ResizeHandle } from "./resize-handle"
import { TaskPanel } from "./task-panel"
import { GoalStatusBadge } from "./goal-status"
import { continuationBanner, goalBadgeView } from "@/lib/mcp-hub/agent/core/goal/derive"
import { useAgentChat } from "./use-agent-chat"
import { useHistoryScroll } from "./use-history-scroll"

const LS_KEY = "agent-last-location"

/**
 * Обратный отсчёт до смены эндпоинта: сколько текущей модели ещё позволено
 * думать. Дедлайн приходит SSE-событием llm-wait при старте LLM-запроса —
 * это таймаут запроса эндпоинта, по истечении которого ход переключится на
 * следующую модель пула. Тик раз в секунду; на нуле — «переключение…»
 * (сервер вот-вот пришлёт «эндпоинт сменён»).
 */
function EndpointCountdown({
  deadlineAt,
  label = "до смены модели",
  expiredText = "переключение эндпоинта…",
}: {
  deadlineAt: number
  label?: string
  /** Текст после нуля: у фазы обработки истечение — не смена эндпоинта. */
  expiredText?: string
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    return visibleInterval(() => setNow(Date.now()), 1000)
  }, [])
  const leftMs = deadlineAt - now
  if (leftMs <= 0) {
    return <span className="tabular-nums text-muted-foreground">{expiredText}</span>
  }
  const total = Math.ceil(leftMs / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  // За последние 30 секунд отсчёт «краснеет»: смена модели уже близко.
  return (
    <span className={total <= 30 ? "tabular-nums text-destructive" : "tabular-nums"}>
      {label} {m}:{String(s).padStart(2, "0")}
    </span>
  )
}

/**
 * Секундомер фазы хода: «уже M:SS» с тиком раз в секунду. Отвечает на вопрос
 * «не повисло ли»: если счётчик растёт, а фаза не меняется минутами — видно
 * сразу, без гадания по неподвижной ленте. Сбрасывается перемонтированием
 * через key на смене фазы (родитель задаёт key по содержимому фазы).
 */
function PhaseElapsed() {
  const [startAt] = useState(() => Date.now())
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    return visibleInterval(() => setNow(Date.now()), 1000)
  }, [])
  const total = Math.max(0, Math.floor((now - startAt) / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return (
    <span className="tabular-nums">
      уже {m}:{String(s).padStart(2, "0")}
    </span>
  )
}

/** Ключ localStorage с размерами панелей (ширина сайдбара/браузера). */
const LS_SIZES_KEY = "agent-panel-sizes"

const SIDEBAR_DEFAULT = 256
const SIDEBAR_MIN = 200
const SIDEBAR_MAX = 440
const BROWSER_DEFAULT = 520
const BROWSER_MIN = 320
const BROWSER_MAX = 960

function locationPreference(raw: unknown): { p: string | null; c: string | null } {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {}
  return { p: typeof value.p === "string" ? value.p : null, c: typeof value.c === "string" ? value.c : null }
}
function sizePreference(raw: unknown): { s: number; b: number } {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {}
  return {
    s: typeof value.s === "number" && Number.isFinite(value.s) ? Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, value.s)) : SIDEBAR_DEFAULT,
    b: typeof value.b === "number" && Number.isFinite(value.b) ? Math.min(BROWSER_MAX, Math.max(BROWSER_MIN, value.b)) : BROWSER_DEFAULT,
  }
}

export function AgentWorkspace() {
  const [location, setLocation] = useJsonUiPreference<{ p: string | null; c: string | null }>(LS_KEY, { p: null, c: null }, locationPreference)
  const { p: projectId, c: chatId } = location
  const setProjectId = useCallback((p: string | null) => setLocation(previous => ({ ...previous, p })), [setLocation])
  const setChatId = useCallback((c: string | null) => setLocation(previous => ({ ...previous, c })), [setLocation])
  const [settingsProject, setSettingsProject] = useState<AgentProject | null>(null)
  const [sidebarOpen, setSidebarOpen] = useBooleanUiPreference("mcp-hub:agent-sidebar-open", true)
  const [planChoice, setPlanChoice] = useState<{ chatId: string | null; baseline: boolean | undefined; value: boolean } | null>(null)
  const [persistChoice, setPersistChoice] = useState<{ chatId: string | null; baseline: boolean | undefined; value: boolean } | null>(null)
  const [browserOpen, setBrowserOpen] = useBooleanUiPreference("mcp-hub:agent-browser-open", false)
  useEffect(() => {
    const open = (event: Event) => {
      if ((event as CustomEvent<{ chatId?: string }>).detail?.chatId === chatId) setBrowserOpen(true)
    }
    window.addEventListener(PANEL_OPEN_EVENT, open)
    return () => window.removeEventListener(PANEL_OPEN_EVENT, open)
  }, [chatId, setBrowserOpen])
  /** Галочка-подтверждение после копирования содержимого чата в буфер. */
  const [chatCopied, setChatCopied] = useState(false)

  // Ширины панелей, настраиваемые перетаскиванием разделителей. Действуют
  // только на десктопе (на мобильном сайдбар — оверлей, браузер скрыт).
  const [sizes, setSizes] = useJsonUiPreference(LS_SIZES_KEY, { s: SIDEBAR_DEFAULT, b: BROWSER_DEFAULT }, sizePreference)
  const { s: sidebarW, b: browserW } = sizes
  // CSS-переменные ширины панелей: тип React.CSSProperties не знает ключей «--…».
  const sidebarStyle: React.CSSProperties & Record<`--${string}`, string> = { "--agent-sidebar-w": `${sidebarW}px` }
  const browserStyle: React.CSSProperties & Record<`--${string}`, string> = { "--agent-browser-w": `${browserW}px` }
  const setSidebarW = useCallback((s: number) => setSizes(previous => ({ ...previous, s })), [setSizes])
  const setBrowserW = useCallback((b: number) => setSizes(previous => ({ ...previous, b })), [setSizes])

  const {
    chat,
    page: historyPage, loadOlder, historyLoading, historyError,
    isLoading,
    streamParts,
    streaming,
    active,
    stopping,
    streamError,
    endpoint,
    llmDeadline,
    llmWaitModel,
    llmWaitPhase,
    llmProcessPhase,
    tasks,
    send,
    confirm,
    stop,
    deleteMessage,
    historyMutating,
    editMessage,
    regenerate,
    refresh,
  } = useAgentChat(chatId)

  // Стартовый адрес браузера — из настроек текущего проекта. Список проектов
  // уже есть в SWR-кэше (его грузит сайдбар по тому же ключу) — запрос дешёвый.
  const { data: projectsData } = useSWR<{ projects: AgentProject[] }>("/api/agent/projects", (u: string) =>
    fetch(u).then((r) => r.json()),
  )
  const activeProjectId = chat?.projectId ?? projectId
  const browserUrl = projectsData?.projects.find((p) => p.id === activeProjectId)?.settings.browserUrl ?? ""

  // Тумблер «План» следует за серверным состоянием чата при его открытии.
  const chatPlanMode = chat?.planMode
  const planMode = planChoice?.chatId === chatId && planChoice.baseline === chatPlanMode ? planChoice.value : chatPlanMode === true
  const setPlanMode = useCallback((value: boolean) => setPlanChoice({ chatId, baseline: chatPlanMode, value }), [chatId, chatPlanMode])

  // Тумблер «Добиваться окончания» — тоже серверное состояние чата.
  // undefined в сторе означает «выключен», поэтому сбрасываем и по нему —
  // иначе при смене чата тумблер «залипал» бы включённым от прошлого чата.
  const chatPersistMode = chat?.persistMode
  const persistMode = persistChoice?.chatId === chatId && persistChoice.baseline === chatPersistMode ? persistChoice.value : chatPersistMode === true
  const setPersistMode = useCallback((value: boolean) => setPersistChoice({ chatId, baseline: chatPersistMode, value }), [chatId, chatPersistMode])

  // Переключение «Добиваться окончания»: мгновенно в UI + PATCH на сервер.
  // Сервер читает режим живьём в идущем ходе, поэтому щелчок ВО ВРЕМЯ работы
  // модели действует сразу — включит проверку завершённости или отменит её.
  const handlePersistModeChange = useCallback(
    (on: boolean) => {
      setPersistMode(on)
      if (!chatId) return
      void fetch(`/api/agent/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ persistMode: on }),
      }).catch(() => {
        // Сеть подвела — вернём тумблер к серверной правде при следующем refresh.
      })
    },
    [chatId, setPersistMode],
  )

  // Автопрокрутка — режим «следования за лентой»: включён, пока пользователь
  // у низа. Ручной уход вверх выключает следование (новые события не утаскивают,
  // появляется стрелка «к последнему»); возврат к низу — рукой или стрелкой —
  // включает обратно. Два принципиальных решения против самопроизвольного
  // отключения (наблюдалось вживую: лента вставала посреди хода):
  // 1) прижатие мгновенным scrollTop = scrollHeight, а не плавным
  //    scrollIntoView — промежуточные позиции плавного полёта выглядели в
  //    onScroll как ручной скролл вверх и гасили следование;
  // 2) во время стрима — интервал, а не только эффект по счётчикам: контент
  //    растёт и ВНУТРИ той же части (текст стрима, заметки «эндпоинт сменён»),
  //    не меняя messageCount/streamParts.length.
  const bottomRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)
  const [showScrollDown, setShowScrollDown] = useState(false)
  const pinToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])
  // Единый пересчёт «где мы»: и для onScroll, и для моментов, когда контент
  // меняется БЕЗ события scroll (пустой чат, схлопывание стрима в сообщение) —
  // иначе стрелка оставалась висеть, когда мотать уже некуда (живой случай:
  // свежий чат на полэкрана со стрелкой поверх строки статуса).
  const recomputeScrollState = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    // Порог 48px: «почти внизу» считается внизу, иначе стрелка мигала бы
    // от каждого подрастания стрима на строку.
    const scrollable = el.scrollHeight - el.clientHeight > 48
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
    // Нечего мотать — это «мы внизу»: следование остаётся включённым.
    followRef.current = atBottom || !scrollable
    setShowScrollDown(scrollable && !atBottom)
  }, [])
  const { requestOlder, onHistoryScroll } = useHistoryScroll({
    chatId, start: historyPage?.start ?? 0, hasOlder: historyPage?.hasOlder ?? false,
    loading: historyLoading, loadOlder, scrollRef, followRef,
  })
  const handleScroll = useCallback(() => {
    recomputeScrollState()
    onHistoryScroll()
  }, [recomputeScrollState, onHistoryScroll])
  const scrollToBottom = useCallback(() => {
    // Стрелка = явное намерение: следование включается сразу, до onScroll —
    // чтобы растущий стрим не обогнал плавную прокрутку и не сбил его снова.
    followRef.current = true
    setShowScrollDown(false)
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" })
  }, [])
  const messageCount = chat?.messages.length ?? 0
  useEffect(() => {
    if (followRef.current) pinToBottom()
    // Контент мог и сжаться (стрим схлопнулся в сообщение) — пересчитать
    // стрелку без события scroll.
    recomputeScrollState()
  }, [chatId, messageCount, streamParts.length, pinToBottom, recomputeScrollState])
  // Пульс следования на время хода: ловит рост контента между изменениями
  // счётчиков. 250мс — глазу непрерывно, нагрузки никакой.
  useEffect(() => {
    if (!streaming) return
    const id = setInterval(() => {
      if (followRef.current) pinToBottom()
      recomputeScrollState()
    }, 250)
    return () => clearInterval(id)
  }, [streaming, pinToBottom, recomputeScrollState])
  // Смена чата — всегда к низу, и стрелка гаснет.
  useEffect(() => {
    followRef.current = true
    pinToBottom()
  }, [chatId, pinToBottom])

  const handleSend = useCallback(
    (text: string, attachments: AgentAttachment[], selection?: RequestSelection, onAccepted?: () => void) => {
      // persistMode уходит на сервер с каждым сообщением: тумблер без этого
      // не действовал (сервер хранит режим в чате и читает его в ходе).
      // Режим независим от плана: включён — добиваемся окончания в любом ходе.
      void send(text, {
        selection, onAccepted,
        attachments: attachments.length ? attachments : undefined,
        planMode,
        persistMode,
      })
    },
    [send, planMode, persistMode],
  )

  // Пин модели чата: сохраняем на сервере (переживает перезагрузку), затем
  // перечитываем чат, чтобы селектор показал серверную правду.
  const [modelSettingsBusy, setModelSettingsBusy] = useState(false)
  const [modelSettingsError, setModelSettingsError] = useState<{ chatId: string; message: string } | null>(null)
  const saveModelSettings = useCallback(
    async (patch: { model?: string | null; reasoningEffort?: string | number | null }) => {
      if (!chatId) return
      setModelSettingsBusy(true)
      setModelSettingsError(null)
      try {
        const response = await fetch(`/api/agent/chats/${chatId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        })
        const result = await response.json()
        if (!response.ok) throw new Error(result.error ?? `Ошибка ${response.status}`)
        refresh()
      } catch (error) {
        setModelSettingsError({ chatId, message: error instanceof Error ? error.message : "Не удалось сохранить настройки модели" })
      } finally {
        setModelSettingsBusy(false)
      }
    },
    [chatId, refresh],
  )
  const handleModelChange = (model: string | null) => void saveModelSettings({ model })
  const handleEffortChange = (reasoningEffort: string | number | null) => void saveModelSettings({ reasoningEffort })

  // «Выполнить план»: снимаем режим плана и просим агента выполнить.
  // persistMode передаётся: если тумблер включён, выполнение плана тоже
  // должно добиваться окончания.
  const runPlan = useCallback(() => {
    setPlanMode(false)
    void send("Выполни составленный план.", { planMode: false, persistMode })
  }, [send, persistMode, setPlanMode])

  // «Продолжить» для прерванного списка задач: перечисляем незакрытые шаги
  // прямо в сообщении. Модель не видит служебных статусов, а без явного
  // перечня она обычно переспрашивает вместо продолжения работы.
  const handleContinueTasks = useCallback(() => {
    const pending = (tasks ?? []).filter((t) => t.status !== "done").map((t) => t.text)
    if (!pending.length) return
    setPlanMode(false)
    void send(
      `Продолжи прерванную работу. Незавершённые шаги:\n${pending.map((t, i) => `${i + 1}. ${t}`).join("\n")}\n` +
        "Не вызывай tasks__set заново — список уже есть. Выполняй шаги по порядку и закрывай каждый через tasks__advance, даже если шаг невозможен.",
      { planMode: false, persistMode },
    )
  }, [tasks, send, persistMode, setPlanMode])

  // Запрос из поиска по чатам: пока не пуст, совпадения подсвечиваются прямо
  // в сообщениях открытого чата. Ставится кликом по результату в сайдбаре,
  // гаснет при обычной смене чата.
  const [searchHighlight, setSearchHighlight] = useState("")

  // Последний pending confirm из истории (для чата, открытого заново во время
  // паузы): показываем кнопки только если ход реально ждёт ответа.
  const awaitingConfirm = chat?.runStatus === "awaiting-confirm"
  const lastConfirmIdx = awaitingConfirm
    ? (chat?.messages ?? []).map((m) => m.role).lastIndexOf("confirm-request")
    : -1

  // Индекс последнего plan-сообщения: кнопка «Выполнить план» только у него.
  const lastPlanIdx = (chat?.messages ?? []).map((m) => m.role).lastIndexOf("plan")

  // История редактируема только в покое: идущий или приостановленный ход
  // держит её в памяти цикла, правка «из-под него» разошлась бы с диском.
  const historyBusy = active || historyMutating

  const {data:compactionView,mutate:refreshCompactionView}=useSWR<{display:Array<{id:string;content:string;indices:number[]}>}>(chatId?`/api/agent/chats/${chatId}/economy`:null,async url=>{const response=await fetch(url);if(!response.ok)throw new Error('Сводка недоступна');return response.json()},{refreshInterval:10000})
  useEffect(()=>{
    const update=(event:Event)=>{if((event as CustomEvent).detail===chatId)void refreshCompactionView()}
    window.addEventListener('agent-request-stale',update)
    return()=>window.removeEventListener('agent-request-stale',update)
  },[chatId,refreshCompactionView])
  async function restoreCompacted(id:string) {
    const response=await fetch(`/api/agent/chats/${chatId}/economy`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({restoreSummary:id})})
    const result=await response.json()
    if(!response.ok)throw new Error(result.error??'Не удалось восстановить исходные сообщения')
    await refreshCompactionView()
    window.dispatchEvent(new CustomEvent('agent-request-stale',{detail:chatId}))
  }

  // Keep only the latest turn's service notes, below all conversation content.
  // Never renumber stored messages: edit/delete/confirm use their original indices.
  const transcript = useMemo(() => chatTranscript(chat?.messages ?? [], streamParts, { active, hasNewer: historyPage?.hasNewer, start: historyPage?.start, compactions: compactionView?.display }), [chat?.messages, streamParts, active, historyPage?.hasNewer, historyPage?.start, compactionView?.display])

  return (
    // Height comes from the dashboard's remaining viewport space. A fixed
    // subtraction or minimum height would bring back the outer page scrollbar.
    <div data-mcp-hub-agent-chat={chatId ?? ""} className="flex h-full min-h-0 w-full overflow-hidden rounded-lg border border-border/60 bg-background">
      {/* Сайдбар: на мобильном перекрывает, на десктопе — колонка настраиваемой
          ширины (CSS-переменная действует только через md:-класс, поэтому
          мобильный оверлей inset-0 она не трогает). */}
      <div
        className={
          sidebarOpen
            ? "absolute inset-0 z-20 bg-background md:static md:z-auto md:flex md:w-[var(--agent-sidebar-w)] md:shrink-0"
            : "hidden"
        }
        style={sidebarStyle}
      >
        <ProjectSidebar
          selectedProjectId={projectId}
          selectedChatId={chatId}
          onSelectProject={setProjectId}
          onSelectChat={(id) => {
            setChatId(id)
            setShowScrollDown(false)
            // Обычный выбор чата гасит подсветку прошлого поиска; клик по
            // результату ставит её заново через onSearchHit (он идёт следом).
            setSearchHighlight("")
            // На мобильном выбор чата закрывает сайдбар.
            if (window.innerWidth < 768) setSidebarOpen(false)
          }}
          onOpenSettings={setSettingsProject}
          onSearchHit={setSearchHighlight}
        />
      </div>

      {sidebarOpen && (
        <ResizeHandle
          axis="x"
          label="ширина сайдбара"
          getSize={() => sidebarW}
          onResize={setSidebarW}
          min={SIDEBAR_MIN}
          max={SIDEBAR_MAX}
          className="hidden md:block"
        />
      )}

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2">
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => setSidebarOpen((v) => !v)}
            aria-label={sidebarOpen ? "скрыть панель" : "показать панель"}
          >
            {sidebarOpen ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeftOpen className="h-4 w-4" />}
          </Button>
          <Bot className="h-4 w-4 shrink-0 text-muted-foreground" />
          {/* Модель в заголовке не показываем: endpoint — это последний выбор
              пула, он живёт до конца сессии и после смены чата показывает
              чужую модель. Актуальные подписи есть у каждого ответа, а
              текущий выбор — в селекторе у композера. */}
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{chat?.title || "Coding Agent"}</span>
          {chat && chat.messages.length > 0 && (
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={async () => {
                const response = await fetch(`/api/agent/chats/${chatId}`)
                if (!response.ok) return
                const full = (await response.json()).chat
                // Полный экспорт: включая свёрнутые размышления, аргументы и
                // результаты инструментов, заметки — всё, что есть в истории.
                navigator.clipboard
                  .writeText(formatChatAsText(full))
                  .then(() => {
                    setChatCopied(true)
                    setTimeout(() => setChatCopied(false), 2000)
                  })
                  .catch(() => {})
              }}
              aria-label="копировать содержимое чата"
              title="копировать содержимое чата (включая размышления и инструменты)"
            >
              {chatCopied ? <Check className="h-4 w-4 text-emerald-500" /> : <Copy className="h-4 w-4" />}
            </Button>
          )}
          <Button
            variant={browserOpen ? "secondary" : "ghost"}
            size="icon"
            className="h-7 w-7"
            onClick={() => setBrowserOpen((v) => !v)}
            aria-label={browserOpen ? "закрыть встроенный браузер" : "открыть встроенный браузер"}
            title="встроенный браузер"
          >
            <Globe className="h-4 w-4" />
          </Button>
        </div>

        {!chatId ? (
          <div className="flex flex-1 items-center justify-center p-6 text-center">
            <div className="max-w-sm space-y-2">
              <Bot className="mx-auto h-10 w-10 text-muted-foreground/50" />
              <h3 className="text-sm font-medium">Выберите или создайте чат</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Агент работает с файлами папки проекта через инструменты MCP-хаба, ходит через пулы LLM и
                спрашивает разрешение на опасные действия.
              </p>
            </div>
          </div>
        ) : (
          <>
            {/* scrollbar-gutter:stable — желоб под скроллбар зарезервирован
                всегда, поэтому компенсация -mr-2 у пузыря пользователя
                (chat-messages) верна и без скроллбара: пузырь занимает пустой
                желоб, зазор справа одинаковый в обоих случаях, и контент не
                прыгает при появлении прокрутки. */}
            <div
              ref={scrollRef}
              onScroll={handleScroll}
              onWheel={event => { if (event.deltaY < 0 && event.currentTarget.scrollTop <= 160) requestOlder() }}
              tabIndex={0}
              aria-label="История чата"
              className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 [overflow-anchor:none] [scrollbar-gutter:stable]"
            >
              {isLoading && (
                <div className="flex justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              )}
              {historyPage?.hasOlder && <div role="status" aria-live="polite" className="flex min-h-7 items-center justify-center gap-2 text-xs text-muted-foreground">
                {historyLoading ? <><Loader2 aria-hidden="true" className="size-4 animate-spin" />Загрузка предыдущих сообщений…</> : historyError ? <>
                  <span>{historyError}</span>
                  <Button size="sm" variant="ghost" onClick={requestOlder}>Повторить загрузку</Button>
                </> : <span>Прокрутите вверх, чтобы загрузить предыдущие сообщения</span>}
              </div>}
              <HistorySummaries summaries={transcript.summaries} disabled={historyBusy} onRestore={id=>void restoreCompacted(id).catch(error=>window.alert(String(error)))} />
              {transcript.history.map(({ msg, origIndex: i }) => {
                return <div key={`${msg.at}-${(historyPage?.start ?? 0) + i}`} data-history-index={(historyPage?.start ?? 0) + i}><HistoryMessage
                msg={msg}
                chatId={chatId}
                highlight={searchHighlight}
                onConfirm={confirm}
                  isPending={awaitingConfirm && i === lastConfirmIdx}
                  onRunPlan={msg.role === "plan" && i === lastPlanIdx && !active ? runPlan : undefined}
                  // Правка истории доступна только в покое: во время хода
                  // движок держит её в памяти цикла, сервер ответил бы 409.
                  onDelete={
                    ["user", "assistant", "plan"].includes(msg.role) && !historyBusy
                      ? mode => {
                          if (mode !== "current" && !window.confirm(mode === "following" ? "Удалить текущее сообщение и все последующие?" : "Удалить текущее сообщение и все предыдущие?")) return
                          void deleteMessage((historyPage?.start ?? 0) + i, mode)
                        }
                      : undefined
                  }
                  onEdit={
                    msg.role === "user" && !historyBusy
                      ? (text, keep, add) => void editMessage((historyPage?.start ?? 0) + i, text, keep, add)
                      : undefined
                  }
                  onRegenerate={msg.role === "assistant" && !historyBusy ? () => void regenerate((historyPage?.start ?? 0) + i) : undefined}
                /></div>
              })}
              {transcript.stream.map(({ part, origIndex: i }) => (
                <StreamPartView key={`sp-${i}`} part={part} onConfirm={confirm} />
              ))}
              {transcript.notes.length > 0 && <div aria-label="Служебные сообщения последнего хода" className="space-y-2">
                {transcript.notes.map(note => <div key={note.key} className="px-1 text-xs text-muted-foreground">{searchHighlight ? highlightText(note.text, searchHighlight) : note.text}</div>)}
              </div>}
              {/* Строка живого статуса: видна ВЕСЬ ход, меняется только
                  содержание по фазе. Раньше между LLM-запросами (исполнение
                  инструментов) она скрывалась — и в лентах с быстрыми
                  инструментами модель с таймером «мигали», а в паузах казалось,
                  что ход завис (живой случай: строка пропала после grep_files).
                  Фазы: llmDeadline без phase — модель думает + обратный отсчёт
                  до смены эндпоинта; phase="wait" — пережидание лимитов с
                  отсчётом до повтора; phase="process" — обработка результатов
                  (в т.ч. инструменты) с ОБРАТНЫМ отсчётом сторожевого срока
                  фазы (requestTimeoutMs эндпоинта) — по требованию: секундомер
                  «уже M:SS» не отвечал, сколько ещё ждать. Имена идущих
                  инструментов знает лента (kind=tool со status=running).
                  Секундомер PhaseElapsed остался только запасным выходом для
                  редких промежутков вовсе без дедлайна. */}
              {/* Условие ОБЯЗАНО совпадать с композером (streaming ||
                  runStatus === "running"): раньше строка жила только по
                  streaming, и при разрыве SSE (реконнект, перекомпиляция,
                  idle-обрыв) исчезала при живом ходе — «Агент работает…» и
                  кнопка стопа есть, а модели с таймером нет (живой случай). */}
              {(() => {
                // ARCH6 §3.1: баннер — производное от записи цели (core/goal/derive).
                const banner = continuationBanner(chat)
                return banner && !active && banner.status !== "stopped" && (
                <div className="rounded-md border p-3 text-sm" role="status">
                  <strong>{banner.status === "waiting" ? "Ожидается автоматическое продолжение" : "Продолжение приостановлено"}</strong>
                  <p>{banner.reason}</p>
                  {banner.status === "waiting" && <>
                    <p>Следующая попытка: {new Date(banner.nextAt).toLocaleTimeString()}</p>
                    <button type="button" className="underline" onClick={() => void stop()}>Остановить ожидание</button>
                  </>}
                </div>
                )
              })()}
              {active &&
                (() => {
                  const running = streamParts.filter((p) => p.kind === "tool" && p.status === "running")
                  const runningLabel =
                    running.length > 0
                      ? running.map((t) => (t.kind === "tool" ? t.name : "")).join(", ") +
                        (running.length > 1 ? ` (${running.length})` : "")
                      : null
                  const phase = llmDeadline !== null ? "think" : runningLabel ? `tools:${runningLabel}` : "process"
                  return (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      {/* endpoint приходит SSE-событием сразу после выбора модели из пула;
                          llmWaitModel перекрывает его, когда ответа ждёт другая
                          модель (vision-делегация) — отсчёт нельзя приписывать
                          рабочей. */}
                      {stopping ? "Останавливается…" : endpoint || llmWaitModel ? (
                        <span>
                          <span className="font-mono">
                            {llmWaitModel ?? `${endpoint!.providerId}/${endpoint!.model}`}
                          </span>
                          {llmDeadline !== null && !llmProcessPhase ? (
                            // Фаза «wait» — запроса в полёте нет, ход пережидает
                            // квоту/кулдаун пула: «думает» здесь было бы ложью.
                            llmWaitPhase ? (
                              " пережидает лимиты…"
                            ) : (
                              " думает…"
                            )
                          ) : runningLabel ? (
                            <>
                              {" выполняет "}
                              <span className="font-mono">{runningLabel}</span>…
                            </>
                          ) : (
                            " обрабатывает результаты…"
                          )}
                        </span>
                      ) : (
                        "Выбор модели из пула…"
                      )}
                      <span aria-hidden>·</span>
                      {llmDeadline !== null ? (
                        // Подпись отсчёта — по фазе: пережидание ведёт к ПОВТОРУ
                        // попытки; обработка результатов — к сторожевому сроку
                        // фазы (обратный отсчёт по требованию: «уже M:SS» не
                        // отвечал, сколько ещё ждать); думание — к смене модели.
                        <EndpointCountdown
                          deadlineAt={llmDeadline}
                          label={llmWaitPhase ? "до повтора" : llmProcessPhase ? "контроль фазы" : undefined}
                          expiredText={llmProcessPhase ? "срок фазы истёк — похоже на зависание" : undefined}
                        />
                      ) : (
                        <PhaseElapsed key={phase} />
                      )}
                    </div>
                  )
                })()}
              {streamError && !historyPage?.hasNewer && <p className="text-center text-xs text-destructive">{streamError}</p>}
              <div ref={bottomRef} />
              {/* Стрелка «к последнему»: sticky у нижней кромки ленты
                  (правильно позиционируется внутри scroll-контейнера без
                  внешнего relative-обёртывания), h-0 — чтобы не добавлять
                  своей высоты в поток сообщений. */}
              {showScrollDown && (
                <div className="pointer-events-none sticky bottom-2 z-10 flex h-0 items-end justify-center">
                  <button
                    type="button"
                    onClick={scrollToBottom}
                    className="pointer-events-auto -translate-y-2 rounded-full border border-border/60 bg-card p-2 text-muted-foreground shadow-md transition-colors hover:bg-muted hover:text-foreground"
                    aria-label="прокрутить к последнему сообщению"
                  >
                    <ArrowDown className="h-4 w-4" />
                  </button>
                </div>
              )}
            </div>
            {tasks && tasks.length > 0 && (
              <TaskPanel
                tasks={tasks}
                model={endpoint ? `${endpoint.providerId}/${endpoint.model}` : null}
                onContinue={handleContinueTasks}
                busy={active}
              />
            )}
            {!active && <GoalStatusBadge {...goalBadgeView(chat)} />}
            {modelSettingsError?.chatId === chatId && <p role="alert" className="px-3 py-1 text-xs text-destructive">{modelSettingsError.message}</p>}
            <RequestStepReview chatId={chatId} active={active} onStop={() => void stop()} />
            <ChatComposer
              key={chatId}
              chatId={chatId}
              contextRevision={chat?.updatedAt ?? 0}
              projectId={chat?.projectId ?? projectId}
              model={chat?.model ?? null}
              onModelChange={handleModelChange}
              reasoningEffort={chat?.reasoningEffort ?? null}
              onEffortChange={handleEffortChange}
              disabled={modelSettingsBusy || historyMutating}
              streaming={active}
              stopping={stopping}
              planMode={planMode}
              onPlanModeChange={setPlanMode}
                persistMode={persistMode}
                onPersistModeChange={handlePersistModeChange}
              onSend={handleSend}
              onStop={() => void stop()}
            />
          </>
        )}
      </div>

      {/* Сплит-браузер: колонка настраиваемой ширины (ручка слева от неё;
          invert — панель растёт влево). На узких экранах прячем: чату тесно. */}
      {browserOpen && (
        <>
          <ResizeHandle
            axis="x"
            label="ширина панели браузера"
            getSize={() => browserW}
            onResize={setBrowserW}
            min={BROWSER_MIN}
            max={BROWSER_MAX}
            invert
            className="hidden md:block"
          />
          <div
            className="hidden min-w-0 shrink-0 md:flex md:w-[var(--agent-browser-w)]"
            style={browserStyle}
          >
            <BrowserPanel
              initialUrl={browserUrl}
              persistKey={chatId}
              savedUrl={chat?.browserUrl ?? null}
              onClose={() => setBrowserOpen(false)}
            />
          </div>
        </>
      )}

      <ProjectSettingsDialog
        project={settingsProject}
        onClose={() => setSettingsProject(null)}
        onSaved={refresh}
      />
    </div>
  )
}
