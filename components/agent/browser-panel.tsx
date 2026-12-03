"use client"

/**
 * Встроенный браузер: сплит справа от чата агента.
 *
 * Страницы грузятся НЕ напрямую, а через серверный прокси хаба
 * (/api/agent/browse/…, см. lib/mcp-hub/browse-proxy.ts): прямой iframe
 * ломался дважды — mixed content (хаб открыт по https, dev-серверы по http)
 * и «не тот localhost» (в браузере пользователя это его машина, а не
 * песочница). Прокси заодно срезает X-Frame-Options/CSP, так что и внешние
 * сайты показываются.
 *
 * История назад/вперёд — собственный стек адресов: реальную history iframe
 * надёжно не отследить. Благодаря прокси iframe same-origin, и адресная
 * строка подхватывает фактический адрес после переходов по ссылкам.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowLeft, ArrowRight, Ban, ExternalLink, RotateCw, SquareTerminal, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { ResizeHandle } from "./resize-handle"
import { useBooleanUiPreference } from "@/hooks/use-ui-preference"
import { PANEL_URL_EVENT } from "@/lib/mcp-hub/defaults/playwright-panel"
import { CONSOLE_MARKER, fromProxyPath, isWindowsPath, toFileProxyPath, toProxyPath } from "@/lib/mcp-hub/browse-proxy"

/** Запись консоли страницы, присланная перехватчиком из iframe. */
interface ConsoleEntry {
  level: "log" | "info" | "warn" | "error" | "debug"
  text: string
  at: number
}

const LEVEL_STYLE: Record<ConsoleEntry["level"], string> = {
  error: "text-red-400",
  warn: "text-yellow-400",
  info: "text-sky-400",
  debug: "text-muted-foreground",
  log: "text-foreground/90",
}

/** Приводит пользовательский ввод к полному URL: «localhost:3000» → «http://…». */
function normalizeUrl(raw: string): string {
  const s = raw.trim()
  if (!s) return ""
  if (/^https?:\/\//i.test(s)) return s
  // Файловые адреса: «/vercel/share/…» (POSIX) или «C:\Users\…» (Windows).
  // Без распознавания буквы диска ввод превратился бы в «http://C:\…».
  if (s.startsWith("/")) return s
  if (isWindowsPath(s)) return s.replace(/\\/g, "/")
  if (s.startsWith("file://")) return s.slice("file://".length) || "/"
  return `http://${s}`
}

/** Адрес — файловый (POSIX-путь или Windows-путь с буквой диска)? */
function isFileAddress(s: string): boolean {
  return s.startsWith("/") || isWindowsPath(s)
}

/** Префикс ключей localStorage с последним адресом браузера (на чат). */
const LS_URL_PREFIX = "agent-browser-url:"

/** Ключ localStorage с высотой консоли (общая для всех чатов). */
const LS_CONSOLE_H_KEY = "agent-browser-console-h"
const CONSOLE_H_DEFAULT = 224
const CONSOLE_H_MIN = 96
const CONSOLE_H_MAX = 600

/** Последний адрес, сохранённый для ключа (чата); ошибки хранилища глотаем. */
function loadPersistedUrl(key: string | null): string | null {
  if (!key) return null
  try {
    return localStorage.getItem(LS_URL_PREFIX + key)
  } catch {
    return null
  }
}

interface BrowserPanelProps {
  /** Стартовый адрес из настроек проекта (settings.browserUrl). */
  initialUrl: string
  /**
   * Ключ запоминания адреса — id открытого чата. Панель сохраняет последний
   * загруженный адрес под этим ключом и восстанавливает его при возврате в
   * чат: у каждого чата свой «последний открытый сайт», настройки проекта —
   * только запасной вариант для чатов, где браузером ещё не пользовались.
   */
  persistKey: string | null
  /**
   * Адрес, сохранённый на сервере в самом чате (chat.browserUrl). Основной
   * источник восстановления: localStorage в превью-iframe бывает изолирован
   * или эфемерен, и «память» терялась при выходе из чата. Чат грузится
   * асинхронно — значение может прийти позже монтирования панели.
   */
  savedUrl: string | null
  onClose: () => void
}

export function BrowserPanel({ initialUrl, persistKey, savedUrl, onClose }: BrowserPanelProps) {
  // Стартовый адрес: сохранённый для чата (локальная копия, затем серверная),
  // иначе — из настроек проекта.
  const startUrl = () =>
    loadPersistedUrl(persistKey) ??
    (savedUrl ? normalizeUrl(savedUrl) : null) ??
    (initialUrl ? normalizeUrl(initialUrl) : "")
  // Стек истории и позиция в нём; url — фактически загруженный адрес.
  const [stack, setStack] = useState<string[]>(() => {
    const n = startUrl()
    return n ? [n] : []
  })
  const [pos, setPos] = useState(() => (stack.length ? 0 : -1))
  // Текст в адресной строке (может отличаться от загруженного, пока печатают).
  const [input, setInput] = useState(() => stack[0] ?? "")
  // Automation changes history/address without assigning src again: otherwise
  // React would reload the live frame after every Playwright action.
  const [frameTarget, setFrameTarget] = useState(() => stack[0] ?? "")
  // Ключ iframe: инкремент = жёсткая перезагрузка (src тот же — React не тронет).
  const [reloadKey, setReloadKey] = useState(0)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  // Пользователь уже навигировал руками в текущем чате? Тогда поздно
  // приехавший с сервера chat.browserUrl не должен перетирать его страницу.
  const navigatedRef = useRef(false)

  // Консоль страницы: записи шлёт перехватчик, внедрённый прокси в HTML.
  const [consoleOpen, setConsoleOpen] = useBooleanUiPreference("mcp-hub:agent-browser-console-open", false)
  const [entries, setEntries] = useState<ConsoleEntry[]>([])
  const consoleEndRef = useRef<HTMLDivElement>(null)

  // Высота консоли настраивается перетаскиванием ручки над её заголовком
  // и запоминается между сессиями.
  const [consoleH, setConsoleH] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(LS_CONSOLE_H_KEY))
      if (Number.isFinite(saved) && saved > 0) return Math.min(CONSOLE_H_MAX, Math.max(CONSOLE_H_MIN, saved))
    } catch {
      // повреждённый localStorage не мешает работе
    }
    return CONSOLE_H_DEFAULT
  })
  const resizeConsole = useCallback((h: number) => {
    setConsoleH(h)
    try {
      localStorage.setItem(LS_CONSOLE_H_KEY, String(h))
    } catch {
      // квота/приватный режим — некритично
    }
  }, [])

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const d = e.data as Record<string, unknown> | null
      // Фильтр по маркеру и источнику: слушаем только НАШ iframe — на странице
      // хаба живут и другие postMessage (HMR, виджеты), их в консоль не надо.
      if (!d || !d[CONSOLE_MARKER] || e.source !== iframeRef.current?.contentWindow) return
      const entry: ConsoleEntry = {
        level: (["log", "info", "warn", "error", "debug"] as const).includes(d.level as ConsoleEntry["level"])
          ? (d.level as ConsoleEntry["level"])
          : "log",
        text: typeof d.text === "string" ? d.text : String(d.text),
        at: typeof d.at === "number" ? d.at : Date.now(),
      }
      // Кольцевой буфер на 500 записей: страница в цикле ошибок не должна
      // съесть память вкладки хаба.
      setEntries((prev) => (prev.length >= 500 ? [...prev.slice(-499), entry] : [...prev, entry]))
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [])

  // Автопрокрутка к последней записи, пока консоль открыта.
  useEffect(() => {
    if (consoleOpen) consoleEndRef.current?.scrollIntoView({ block: "end" })
  }, [entries, consoleOpen])

  const errorCount = entries.reduce((n, e) => n + (e.level === "error" ? 1 : 0), 0)

  const url = pos >= 0 ? stack[pos] : ""
  // Адрес для iframe: файловые пути (POSIX «/…» и Windows «C:/…») — файловая
  // схема прокси (листинг папки или содержимое файла), полные URL — http(s)-прокси.
  const frameSrc = frameTarget ? (isFileAddress(frameTarget) ? toFileProxyPath(frameTarget) : (toProxyPath(frameTarget) ?? frameTarget)) : "about:blank"

  // Новая загрузка (адрес или жёсткая перезагрузка) — чистый лист консоли,
  // как в devtools без «preserve log»: старые записи о другой странице путают.
  const [consolePage, setConsolePage] = useState({ url, reloadKey })
  if (consolePage.url !== url || consolePage.reloadKey !== reloadKey) {
    setConsolePage({ url, reloadKey })
    setEntries([])
  }

  // Явное сохранение в точках навигации, а НЕ эффектом на смену url: эффект
  // в момент переключения чата сработал бы со старым url и новым ключом,
  // перезаписав сохранённый адрес нового чата адресом предыдущего.
  // Пишем в два места: localStorage — мгновенное локальное чтение, сервер
  // (PATCH chat.browserUrl) — источник правды, переживающий перезагрузки и
  // изолированные хранилища. Ошибки сети глотаем: браузер работает и без памяти.
  const persistUrl = useCallback(
    (addr: string) => {
      if (!persistKey || !addr) return
      try {
        localStorage.setItem(LS_URL_PREFIX + persistKey, addr)
      } catch {
        // квота/приватный режим — некритично
      }
      void fetch(`/api/agent/chats/${persistKey}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ browserUrl: addr }),
      }).catch(() => {})
    },
    [persistKey],
  )

  const navigate = useCallback(
    (raw: string) => {
      const next = normalizeUrl(raw)
      if (!next) return
      navigatedRef.current = true
      setInput(next)
      setFrameTarget(next)
      persistUrl(next)
      setStack((prev) => {
        // Переход обрезает «вперёд»-хвост, как в настоящем браузере.
        const base = prev.slice(0, pos + 1)
        // Повторный ввод текущего адреса — это перезагрузка, не новый шаг.
        if (base[base.length - 1] === next) {
          setReloadKey((k) => k + 1)
          return prev
        }
        setPos(base.length)
        return [...base, next]
      })
    },
    [pos, persistUrl],
  )

  const goBack = useCallback(() => {
    setPos((p) => {
      const np = Math.max(0, p - 1)
      setInput(stack[np] ?? "")
      setFrameTarget(stack[np] ?? "")
      if (stack[np]) persistUrl(stack[np])
      return np
    })
  }, [stack, persistUrl])

  const goForward = useCallback(() => {
    setPos((p) => {
      const np = Math.min(stack.length - 1, p + 1)
      setInput(stack[np] ?? "")
      setFrameTarget(stack[np] ?? "")
      if (stack[np]) persistUrl(stack[np])
      return np
    })
  }, [stack, persistUrl])

  // iframe через прокси same-origin: после переходов по ссылкам внутри
  // страницы подхватываем фактический адрес и показываем ИСХОДНЫЙ URL
  // (без /api/agent/browse/…). SecurityError на всякий случай глотаем.
  const handleLoad = useCallback(() => {
    try {
      const actual = iframeRef.current?.contentWindow?.location.href
      if (!actual || actual === "about:blank") return
      const display = fromProxyPath(actual) ?? actual
      setInput(display)
      // Переходы по ссылкам ВНУТРИ страницы не проходят через navigate —
      // сохраняем и их, чтобы чат запомнил фактически открытую страницу.
      persistUrl(display)
    } catch {
      // кросс-доменный iframe (прямая загрузка без прокси): адрес недоступен
    }
  }, [persistUrl])

  // Смена чата (persistKey) — восстанавливаем его последний адрес, а если
  // такого нет — стартовый URL из настроек проекта. Так каждый чат помнит
  // свой открытый сайт. savedUrl и initialUrl тоже в зависимостях: чат
  // грузится асинхронно, и серверный адрес часто приезжает ПОСЛЕ монтирования
  // панели — эффект должен примениться повторно, когда он появится. Но если
  // пользователь уже начал навигацию руками (navigatedRef), позднее прибытие
  // серверного значения не должно перетирать его текущую страницу.
  useEffect(() => {
    navigatedRef.current = false
  }, [persistKey])
  useEffect(() => {
    if (navigatedRef.current) return
    const n =
      loadPersistedUrl(persistKey) ??
      (savedUrl ? normalizeUrl(savedUrl) : null) ??
      (initialUrl ? normalizeUrl(initialUrl) : "")
    setStack(n ? [n] : [])
    setPos(n ? 0 : -1)
    setInput(n)
    setFrameTarget(n)
  }, [persistKey, savedUrl, initialUrl])

  useEffect(() => {
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<{ chatId?: string; url?: string }>).detail
      if (detail?.chatId !== persistKey || typeof detail.url !== "string") return
      const next = detail.url === "about:blank" ? "" : detail.url
      navigatedRef.current = true
      setInput(next)
      if (next) persistUrl(next)
      setStack((current) => {
        if (current[pos] === next) return current
        const history = current.slice(0, pos + 1)
        setPos(history.length)
        return [...history, next]
      })
    }
    window.addEventListener(PANEL_URL_EVENT, sync)
    return () => window.removeEventListener(PANEL_URL_EVENT, sync)
  }, [persistKey, persistUrl, pos])



  return (
    <div className="flex h-full min-w-0 flex-1 flex-col border-l border-border/60">
      {/* Панель навигации. Адресная строка сидит с запасом от верхнего края
          (py-2.5) — по просьбе заказчика чуть ниже, чем в референсе. */}
      <div className="flex items-center gap-1.5 border-b border-border/60 px-2 py-2.5">
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          onClick={goBack}
          disabled={pos <= 0}
          aria-label="назад"
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          onClick={goForward}
          disabled={pos >= stack.length - 1}
          aria-label="вперёд"
        >
          <ArrowRight className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          onClick={() => { setFrameTarget(url); setReloadKey((k) => k + 1) }}
          disabled={!url}
          aria-label="обновить"
        >
          <RotateCw className="h-4 w-4" />
        </Button>
        <form
          className="min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault()
            navigate(input)
          }}
        >
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="localhost:3000, полный URL или путь /vercel/share/…"
            className="h-7 font-mono text-xs"
            aria-label="адрес страницы"
          />
        </form>
        <Button
          variant={consoleOpen ? "secondary" : "ghost"}
          size="icon"
          className="relative h-7 w-7 shrink-0"
          onClick={() => setConsoleOpen((v) => !v)}
          disabled={!url}
          aria-label={consoleOpen ? "скрыть консоль страницы" : "показать консоль страницы"}
          title="консоль страницы"
        >
          <SquareTerminal className="h-4 w-4" />
          {errorCount > 0 && !consoleOpen && (
            <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-red-500" aria-hidden="true" />
          )}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          onClick={() => url && window.open(url, "_blank", "noopener,noreferrer")}
          disabled={!url}
          aria-label="открыть в новой вкладке"
          title="открыть в новой вкладке (для сайтов, запрещающих iframe)"
        >
          <ExternalLink className="h-4 w-4" />
        </Button>
        <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={onClose} aria-label="закрыть браузер">
          <X className="h-4 w-4" />
        </Button>
      </div>

        <>
          <iframe
            key={`${persistKey}-${reloadKey}`}
            ref={iframeRef}
            data-mcp-hub-browser-panel={persistKey ?? ""}
            src={frameSrc}
            onLoad={handleLoad}
            className="min-h-0 flex-1 border-0 bg-white"
            title="встроенный браузер"
            sandbox="allow-scripts allow-forms allow-popups allow-modals"
          />
          {consoleOpen && (
            <ResizeHandle
              axis="y"
              label="высота консоли"
              getSize={() => consoleH}
              onResize={resizeConsole}
              min={CONSOLE_H_MIN}
              max={CONSOLE_H_MAX}
              invert
            />
          )}
          {consoleOpen && (
            <div
              className="flex shrink-0 flex-col border-t border-border/60 bg-background"
              style={{ height: consoleH }}
            >
              <div className="flex items-center gap-2 border-b border-border/40 px-2 py-1">
                <SquareTerminal className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                <span className="text-xs font-medium text-muted-foreground">
                  Консоль
                  {entries.length > 0 && ` · ${entries.length}`}
                  {errorCount > 0 && <span className="text-red-400">{` · ошибок: ${errorCount}`}</span>}
                </span>
                <div className="ml-auto flex items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    onClick={() => setEntries([])}
                    disabled={entries.length === 0}
                    aria-label="очистить консоль"
                    title="очистить"
                  >
                    <Ban className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    onClick={() => setConsoleOpen(false)}
                    aria-label="скрыть консоль"
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1 font-mono text-xs leading-relaxed">
                {entries.length === 0 ? (
                  <p className="py-2 text-muted-foreground">
                    Пока пусто — сюда попадают console.log/warn/error и необработанные ошибки страницы.
                  </p>
                ) : (
                  entries.map((e, i) => (
                    <div
                      key={`${e.at}-${i}`}
                      className={cn("flex gap-2 border-b border-border/20 py-0.5", LEVEL_STYLE[e.level])}
                    >
                      <span className="shrink-0 tabular-nums text-muted-foreground/60">
                        {new Date(e.at).toLocaleTimeString("ru-RU")}
                      </span>
                      <span className="min-w-0 whitespace-pre-wrap break-all">{e.text}</span>
                    </div>
                  ))
                )}
                <div ref={consoleEndRef} />
              </div>
            </div>
          )}
        </>
    </div>
  )
}
