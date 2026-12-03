"use client"

/**
 * Сайдбар агента: проекты (папки) и чаты выбранного проекта.
 * Создание проекта добавляет папку в разрешённые директории хаба,
 * удаление — убирает (если папка не была там до проекта).
 */

import { visibleInterval } from "@/hooks/visible-interval"
import { useEffect, useState } from "react"
import useSWR from "swr"
import { FolderOpen, FolderPlus, Loader2, MessageSquarePlus, Search, Settings2, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { DirectoryPicker } from "@/components/directory-picker"
import { cn } from "@/lib/utils"
import { formatDuration } from "./format"
import type {
  AgentActivitySnapshot,
  AgentChatActivity,
  AgentChatSummary,
  AgentProject,
  AgentProjectActivity,
} from "@/lib/mcp-hub/agent/types"
import type { ChatSearchHit } from "@/lib/mcp-hub/agent/store"
import { highlightText } from "./highlight"

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${res.status}`)
  return res.json()
}

/**
 * Индикатор папки проекта: спиннер, пока хотя бы один чат проекта в работе.
 * Ход живёт на сервере и не прерывается уходом из чата, поэтому папка —
 * единственное место, где видно фоновую работу в неоткрытом чате.
 */
function ProjectActivityBadge({ activity }: { activity: AgentProjectActivity | undefined }) {
  if (!activity) return null
  const { running, awaitingConfirm } = activity
  if (running === 0 && awaitingConfirm === 0) return null

  const label =
    running > 0
      ? `в работе чатов: ${running}${awaitingConfirm > 0 ? `, ждут подтверждения: ${awaitingConfirm}` : ""}`
      : `ждут подтверждения: ${awaitingConfirm}`

  return (
    <span className="flex shrink-0 items-center gap-1" title={label}>
      <span className="sr-only">{label}</span>
      {running > 0 ? (
        <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin text-primary" />
      ) : (
        <span aria-hidden className="h-2 w-2 animate-pulse rounded-full bg-warning" />
      )}
      {running + awaitingConfirm > 1 && (
        <span aria-hidden className="font-mono text-[10px] text-muted-foreground">
          {running + awaitingConfirm}
        </span>
      )}
    </span>
  )
}

/**
 * Индикатор строки чата: спиннер + прогресс шагов и живой таймер текущего шага.
 * Данные берутся из снимка активности, а не из сводки чата: снимок сверен с
 * реестром идущих ходов, поэтому «running», оставшийся в файле после
 * перезапуска процесса, здесь уже не светится.
 */
function ChatActivityRow({ activity, now }: { activity: AgentChatActivity; now: number }) {
  if (activity.runStatus === "awaiting-confirm") {
    return (
      <span className="flex items-center gap-1.5 text-[10px] text-warning">
        <span aria-hidden className="h-1.5 w-1.5 animate-pulse rounded-full bg-warning" />
        ждёт подтверждения
      </span>
    )
  }

  const { tasksDone, tasksTotal, currentTask, currentTaskStartedAt } = activity
  return (
    <span className="flex items-center gap-1.5 text-[10px] text-primary">
      <Loader2 aria-hidden className="h-3 w-3 shrink-0 animate-spin" />
      <span className="min-w-0 truncate">
        {tasksTotal > 0 ? `Задача ${Math.min(tasksDone + 1, tasksTotal)} из ${tasksTotal}` : "идёт ход"}
        {currentTaskStartedAt != null && ` · ${formatDuration(now - currentTaskStartedAt)}`}
      </span>
      {currentTask && <span className="sr-only">{currentTask}</span>}
    </span>
  )
}

export function ProjectSidebar({
  selectedProjectId,
  selectedChatId,
  onSelectProject,
  onSelectChat,
  onOpenSettings,
  onSearchHit,
}: {
  selectedProjectId: string | null
  selectedChatId: string | null
  onSelectProject: (id: string | null) => void
  onSelectChat: (id: string | null) => void
  onOpenSettings: (project: AgentProject) => void
  /** Чат открыт кликом по результату поиска: воркспейс подсветит запрос в сообщениях. */
  onSearchHit?: (query: string) => void
}) {
  const { data: projectsData, mutate: mutateProjects } = useSWR<{ projects: AgentProject[] }>(
    "/api/agent/projects",
    fetcher,
  )
  const [chatCursor, setChatCursor] = useState({ project: "", offset: 0 })
  const chatOffset = chatCursor.project === selectedProjectId ? chatCursor.offset : 0
  const { data: chatsData, mutate: mutateChats } = useSWR<{ chats: AgentChatSummary[]; page?: { start: number; end: number; total: number } }>(
    selectedProjectId ? `/api/agent/chats?projectId=${selectedProjectId}&limit=50&offset=${chatOffset}` : null,
    fetcher,
    { refreshInterval: 5000 },
  )
  // Активность опрашивается чаще списков: индикатор должен зажигаться сразу
  // после старта хода в другом чате, а снимок дешёвый (только незавершённые).
  const { data: activity } = useSWR<AgentActivitySnapshot>("/api/agent/activity", fetcher, {
    refreshInterval: (latest) => Object.keys(latest?.chats ?? {}).length ? 3000 : 10_000,
  })

  const chatActivity = activity?.chats ?? {}
  const hasLiveTask = Object.values(chatActivity).some((a) => a.currentTaskStartedAt != null)
  // Тикер для таймеров активных шагов; не крутится, когда нечего считать.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!hasLiveTask) return
    return visibleInterval(() => setNow(Date.now()), 1000)
  }, [hasLiveTask])

  const [createOpen, setCreateOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  // Поиск по СОДЕРЖИМОМУ чатов всех проектов: сервер сканирует заголовки и
  // тексты сообщений (/api/agent/search). Запрос дебаунсится, чтобы не
  // перечитывать все файлы чатов на каждый символ.
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [debouncedQuery, setDebouncedQuery] = useState("")
  useEffect(() => {
    const id = setTimeout(() => setDebouncedQuery(searchQuery.trim()), 300)
    return () => clearTimeout(id)
  }, [searchQuery])
  const { data: searchData, isLoading: searchLoading } = useSWR<{ hits: ChatSearchHit[] }>(
    searchOpen && debouncedQuery ? `/api/agent/search?q=${encodeURIComponent(debouncedQuery)}` : null,
    fetcher,
    { keepPreviousData: true },
  )
  // Подсветка в открытом чате всегда синхронна текущему запросу: правка слова
  // в поле сразу перекрашивает совпадения, а выход из поиска (тумблер, Escape,
  // стёртый запрос) гасит их. Раньше подсветка ставилась только кликом по
  // результату и «застревала» на старом слове при изменении запроса.
  const searchActive = searchOpen && debouncedQuery.length > 0
  useEffect(() => {
    onSearchHit?.(searchActive ? debouncedQuery : "")
  }, [searchActive, debouncedQuery, onSearchHit])
  const [newName, setNewName] = useState("")
  const [newDir, setNewDir] = useState("")
  const [busy, setBusy] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<AgentProject | null>(null)

  const projects = projectsData?.projects ?? []
  const chats = chatsData?.chats ?? []
  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null

  // Пока идёт поиск, обычный список чатов проекта скрыт: показываются
  // результаты по всем проектам с сниппетами совпадений.
  const searching = searchOpen && debouncedQuery.length > 0
  const searchHits = searchData?.hits ?? []

  const createProject = async () => {
    setBusy(true)
    setCreateError(null)
    try {
      const res = await fetch("/api/agent/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName, dir: newDir }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        setCreateError(typeof json.error === "string" ? json.error : `ошибка ${res.status}`)
        return
      }
      setCreateOpen(false)
      setNewName("")
      setNewDir("")
      await mutateProjects()
      if (json.project?.id) onSelectProject(json.project.id)
    } finally {
      setBusy(false)
    }
  }

  const deleteProject = async (p: AgentProject) => {
    setBusy(true)
    try {
      await fetch(`/api/agent/projects/${p.id}`, { method: "DELETE" })
      setDeleteTarget(null)
      if (selectedProjectId === p.id) {
        onSelectProject(null)
        onSelectChat(null)
      }
      await mutateProjects()
    } finally {
      setBusy(false)
    }
  }

  const createChat = async () => {
    setChatCursor({ project: selectedProjectId ?? "", offset: 0 })
    if (!selectedProjectId) return
    const res = await fetch("/api/agent/chats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: selectedProjectId }),
    })
    const json = await res.json().catch(() => ({}))
    await mutateChats()
    if (json.chat?.id) onSelectChat(json.chat.id)
  }

  const deleteChat = async (id: string) => {
    await fetch(`/api/agent/chats/${id}`, { method: "DELETE" })
    if (selectedChatId === id) onSelectChat(null)
    await mutateChats()
  }

  return (
    // Ширину задаёт обёртка в agent-workspace (регулируется ручкой) — здесь
    // только w-full: фиксированный md:w-64 игнорировал бы перетаскивание,
    // контент отставал от растянутой колонки.
    <div className="flex h-full min-h-0 w-full flex-col gap-3 overflow-y-auto overscroll-contain p-3 md:shrink-0 md:border-r md:border-border/60">
      <div>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Проекты</h3>
          <div className="flex items-center">
            {/* Поиск живёт в шапке «Проекты»: он глобальный, по чатам ВСЕХ проектов. */}
            <Button
              variant="ghost"
              size="icon"
              className={cn("h-7 w-7", searchOpen && "text-primary")}
              onClick={() => {
                setSearchOpen((v) => {
                  if (v) setSearchQuery("")
                  return !v
                })
              }}
              aria-label={searchOpen ? "закрыть поиск по чатам" : "поиск по чатам"}
              aria-expanded={searchOpen}
            >
              <Search className="h-4 w-4" />
            </Button>
            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setCreateOpen(true)} aria-label="новый проект">
              <FolderPlus className="h-4 w-4" />
            </Button>
          </div>
        </div>
        {searchOpen && (
          <div className="relative mb-2">
            <Search aria-hidden className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setSearchOpen(false)
                  setSearchQuery("")
                }
              }}
              placeholder="Поиск по содержимому чатов…"
              className="h-8 pl-7 pr-7 text-sm"
              aria-label="поиск по чатам"
            />
            {searchQuery && (
              <button
                type="button"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                onClick={() => setSearchQuery("")}
                aria-label="очистить поиск"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
        {searching ? (
          /* Результаты по всем проектам: клик переключает проект и открывает чат. */
          <div>
            {searchLoading && searchHits.length === 0 && <p className="text-xs text-muted-foreground">Поиск…</p>}
            {!searchLoading && searchHits.length === 0 && (
              <p className="text-xs text-muted-foreground">Ничего не найдено по запросу «{debouncedQuery}».</p>
            )}
            <ul className="space-y-1">
              {searchHits.map((h) => (
                <li key={h.chatId}>
                  <button
                    type="button"
                    className={cn(
                      "block w-full rounded-md px-2 py-1.5 text-left text-sm",
                      selectedChatId === h.chatId ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
                    )}
                    onClick={() => {
                      if (h.projectId !== selectedProjectId) onSelectProject(h.projectId)
                      onSelectChat(h.chatId)
                      // После выбора чата — чтобы сброс подсветки в onSelectChat
                      // не затёр только что установленный запрос.
                      onSearchHit?.(debouncedQuery)
                    }}
                  >
                    <span className="block truncate">{highlightText(h.title || "Новый чат", debouncedQuery)}</span>
                    {/* line-clamp вместо truncate: совпадение сидит в середине
                        сниппета, и однострочная обрезка прятала бы подсветку. */}
                    {h.snippet && (
                      <span className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-muted-foreground">
                        {highlightText(h.snippet, debouncedQuery)}
                      </span>
                    )}
                    <span className="mt-0.5 block text-[10px] text-muted-foreground">
                      {h.projectName}
                      {h.matchCount > 0 && ` · совпадений: ${h.matchCount}`}
                      {" · "}
                      {new Date(h.updatedAt).toLocaleString("ru-RU", {
                        day: "numeric",
                        month: "short",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <>
        {projects.length === 0 && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            Проектов нет. Создайте первый: укажите папку с кодом — она автоматически попадёт в разрешённые директории.
          </p>
        )}
        <ul className="space-y-1">
          {projects.map((p) => (
            <li key={p.id}>
              <div
                className={cn(
                  "group flex items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                  selectedProjectId === p.id ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
                )}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  onClick={() => {
                    onSelectProject(p.id)
                    onSelectChat(null)
                  }}
                >
                  <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 truncate">{p.name}</span>
                      {/* Режим пула — жёсткая привязка без отката: без лейбла
                          причину ошибки «пул выключен» пришлось бы искать в
                          настройках каждого проекта. */}
                      <span
                        className={cn(
                          "shrink-0 rounded border px-1 py-px font-mono text-[9px] uppercase leading-3 tracking-wide",
                          p.settings.poolMode === "router" || p.settings.poolMode === "supervisor"
                            ? "border-primary/40 text-primary"
                            : "border-border text-muted-foreground",
                        )}
                        title={
                          p.settings.poolMode === "router"
                            ? "режим Роутер: модель из пула ROUTER"
                            : p.settings.poolMode === "supervisor"
                              ? "режим Надзиратель: воркер работает, модель из пула ROUTER судит контрольные точки"
                              : "режим Воркер: прямой эндпоинт из пула «LLM воркеры»"
                        }
                      >
                        {p.settings.poolMode === "router" ? "роутер" : p.settings.poolMode === "supervisor" ? "надзор" : "воркер"}
                      </span>
                    </span>
                    <span className="block truncate font-mono text-[10px] text-muted-foreground">{p.dir}</span>
                  </span>
                  <ProjectActivityBadge activity={activity?.projects[p.id]} />
                </button>
                <button
                  type="button"
                  className="hidden shrink-0 text-muted-foreground hover:text-foreground group-hover:block"
                  onClick={() => onOpenSettings(p)}
                  aria-label={`настройки проекта ${p.name}`}
                >
                  <Settings2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  className="hidden shrink-0 text-muted-foreground hover:text-destructive group-hover:block"
                  onClick={() => setDeleteTarget(p)}
                  aria-label={`удалить проект ${p.name}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </li>
          ))}
        </ul>
          </>
        )}
      </div>

      {selectedProject && !searching && (
        <div className="min-h-0 flex-1">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Чаты</h3>
            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => void createChat()} aria-label="новый чат">
              <MessageSquarePlus className="h-4 w-4" />
            </Button>
          </div>
          {chatsData?.page && chatsData.page.total > 50 && <div className="mb-2 flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
            <Button size="sm" variant="ghost" disabled={chatsData.page.start === 0} onClick={() => setChatCursor({ project: selectedProjectId!, offset: Math.max(0, chatsData.page!.start - 50) })}>Назад</Button>
            <span>{chatsData.page.start + 1}–{chatsData.page.end} / {chatsData.page.total}</span>
            <Button size="sm" variant="ghost" disabled={chatsData.page.end >= chatsData.page.total} onClick={() => setChatCursor({ project: selectedProjectId!, offset: chatsData.page!.end })}>Далее</Button>
          </div>}
          {chats.length === 0 && <p className="text-xs text-muted-foreground">Чатов пока нет.</p>}
          <ul className="space-y-1">
            {chats.map((c) => (
              <li key={c.id}>
                <div
                  className={cn(
                    "group flex items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                    selectedChatId === c.id ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
                  )}
                >
                  <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onSelectChat(c.id)}>
                    <span className="block truncate">{c.title || "Новый чат"}</span>
                    {chatActivity[c.id] ? (
                      <ChatActivityRow activity={chatActivity[c.id]} now={now} />
                    ) : (
                      <span className="block text-[10px] text-muted-foreground">
                        {new Date(c.updatedAt).toLocaleString("ru-RU", {
                          day: "numeric",
                          month: "short",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="hidden shrink-0 text-muted-foreground hover:text-destructive group-hover:block"
                    onClick={() => void deleteChat(c.id)}
                    aria-label="удалить чат"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Диалог создания проекта */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Новый проект</DialogTitle>
            <DialogDescription>
              Папка проекта будет добавлена в разрешённые директории хаба — инструменты агента получат к ней доступ.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <label htmlFor="proj-name" className="mb-1 block text-xs text-muted-foreground">
                Название
              </label>
              <Input id="proj-name" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Мой проект" />
            </div>
            <div>
              <label htmlFor="proj-dir" className="mb-1 block text-xs text-muted-foreground">
                Папка (абсолютный путь)
              </label>
              <div className="flex gap-2">
                <Input
                  id="proj-dir"
                  value={newDir}
                  onChange={(e) => setNewDir(e.target.value)}
                  placeholder="/absolute/path"
                  className="font-mono text-xs"
                />
                <Button type="button" variant="outline" onClick={() => setPickerOpen(true)}>
                  Обзор
                </Button>
              </div>
            </div>
            {createError && <p className="text-xs text-destructive">{createError}</p>}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              Отмена
            </Button>
            <Button disabled={busy || !newName.trim() || !newDir.trim()} onClick={() => void createProject()}>
              {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              Создать
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Диалог удаления проекта */}
      <Dialog open={deleteTarget !== null} onOpenChange={(v) => !v && setDeleteTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Удалить проект?</DialogTitle>
            <DialogDescription>
              {deleteTarget?.dirWasPreexisting
                ? "Папка останется в разрешённых директориях: она была там до создания проекта."
                : "Папка будет убрана из разрешённых директорий хаба. Файлы проекта на диске не трогаются."}{" "}
              История чатов проекта удалится.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
              Отмена
            </Button>
            <Button variant="destructive" disabled={busy} onClick={() => deleteTarget && void deleteProject(deleteTarget)}>
              {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              Удалить
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DirectoryPicker open={pickerOpen} onOpenChange={setPickerOpen} onSelect={(dir) => setNewDir(dir)} />
    </div>
  )
}
