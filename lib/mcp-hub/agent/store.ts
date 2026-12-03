import { readTokenEconomyProfile } from "./core/policy/settings-snapshot"
import { validatePermissionRules } from "../pipeline/permissions"
import { validateProjectHooks } from "../pipeline/hooks-format"
import { aggregateTurnUsage } from "./turn-usage"
import { removeEconomyData } from "./token-economy-store"
import { invalidateContextJournal } from './context-journal'
import { removeRequests } from "./request-journal"
import { removeToolActions, recoverToolActions, requireToolActionVerification } from "./tool-action-journal"
import { validateAgentSystemPrompt } from "./system-prompt"
import { EXPERIMENT_NAMES } from "../defaults/experiments"
/**
 * Projects remain JSON; chats reference immutable message blocks.
 * Legacy full JSON chats migrate on save. Failed manifest commits preserve history.
 */

import fs from "node:fs"
import { readChatData, writeChatData, removeChatData } from "./chat-storage"
import path from "node:path"
import crypto from "node:crypto"
import { getHubHome } from "@/lib/mcp-hub/cache-dir"
import { chatPageIndex, readChatPage, removeChatPages, writeChatPages } from "./chat-pages"
import { chatRepository } from "./core/chat-repository"
import { updateGoal } from "./core/goal/machine"
import { completionSpecOf } from "./core/policy/build"
import { modeOf } from "./core/policy/mode"
import type {
  AgentActivitySnapshot,
  AgentAttachment,
  AgentChat,
  AgentChatSummary,
  AgentMessage,
  AgentProject,
  AgentProjectSettings,
  ChatRunStatus,
} from "./types"

const DEFAULT_SETTINGS: AgentProjectSettings = {
  poolMode: "worker",
  confirmMode: "dangerous",
  toolServers: [],
}

function agentDir(): string {
  return path.join(getHubHome(), "agent")
}
function projectsFile(): string {
  return path.join(agentDir(), "projects.json")
}
export function chatsDir(): string {
  return path.join(agentDir(), "chats")
}
function chatFile(chatId: string): string {
  // id генерируется нами, но защищаемся от подстановки пути на случай, если
  // идентификатор придёт из URL раньше валидации.
  if (!/^[a-z0-9_-]+$/i.test(chatId)) throw new Error(`недопустимый id чата: ${chatId}`)
  return path.join(chatsDir(), `${chatId}.json`)
}
export function uploadsDir(chatId: string): string {
  if (!/^[a-z0-9_-]+$/i.test(chatId)) throw new Error(`недопустимый id чата: ${chatId}`)
  return path.join(agentDir(), "uploads", chatId)
}

function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf-8")
  fs.renameSync(tmp, file)
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T
  } catch {
    return null
  }
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`
}

// ---------------------------------------------------------------------------
// Проекты
// ---------------------------------------------------------------------------

export function listProjects(): AgentProject[] {
  const raw = readJson<{ projects: AgentProject[] }>(projectsFile())
  return Array.isArray(raw?.projects) ? raw.projects : []
}

function saveProjects(projects: AgentProject[]): void {
  writeJsonAtomic(projectsFile(), { projects })
}

export function getProject(id: string): AgentProject | null {
  return listProjects().find((p) => p.id === id) ?? null
}

export interface CreateProjectInput {
  name: string
  dir: string
  /** Папка уже была в allowedDirectories до создания (заполняет вызывающий). */
  dirWasPreexisting: boolean
}

/**
 * Проверка папки проекта, отделённая от создания: API-слой зовёт её ДО
 * синка allowedDirectories, чтобы несуществующий путь не попал в конфиг.
 */
export function validateProjectDir(dir: string): string {
  if (!path.isAbsolute(dir)) throw new Error("путь к папке должен быть абсолютным")
  const resolved = path.resolve(dir)
  const st = fs.statSync(resolved, { throwIfNoEntry: false })
  if (!st?.isDirectory()) throw new Error(`папка не существует: ${resolved}`)
  return resolved
}

export function createProject(input: CreateProjectInput): AgentProject {
  const name = input.name.trim()
  if (!name) throw new Error("имя проекта пустое")
  const dir = validateProjectDir(input.dir)

  const project: AgentProject = {
    id: newId("ap"),
    name,
    dir,
    createdAt: Date.now(),
    dirWasPreexisting: input.dirWasPreexisting,
    settings: { ...DEFAULT_SETTINGS },
  }
  const projects = listProjects()
  projects.unshift(project)
  saveProjects(projects)
  return project
}

/**
 * S21, Д16: переопределение методик проекта (живой A/B: рука B доставляется
 * хабу через PATCH настроек проекта — env клиента до процесса хаба не доходит).
 * Валидация при сохранении: список — массив известных имён (EXPERIMENT_NAMES),
 * unknown → ошибка с именем (клиент получит 400, а не тихо «включённый»
 * несуществующий эксперимент); exclusive — строго boolean.
 */
export function validateProjectExperiments(raw: unknown): { list: string[]; exclusive: boolean } | undefined {
  if (raw === null || raw === undefined) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Некорректные experiments проекта: ожидается { list, exclusive }")
  const { list, exclusive } = raw as { list?: unknown; exclusive?: unknown }
  if (!Array.isArray(list)) throw new Error("Некорректные experiments проекта: list должен быть массивом")
  const known = EXPERIMENT_NAMES as readonly string[]
  for (const name of list) {
    if (typeof name !== "string" || !known.includes(name)) throw new Error(`Неизвестная методика в experiments проекта: ${String(name)}`)
  }
  if (typeof exclusive !== "boolean") throw new Error("Некорректные experiments проекта: exclusive должен быть boolean")
  return { list: [...new Set(list as string[])], exclusive }
}

export function updateProject(
  id: string,
  patch: { name?: string; settings?: Partial<AgentProjectSettings> },
): AgentProject {
  const projects = listProjects()
  const p = projects.find((x) => x.id === id)
  if (!p) throw new Error(`проект не найден: ${id}`)
  if (patch.name !== undefined) {
    const name = patch.name.trim()
    if (!name) throw new Error("имя проекта пустое")
    p.name = name
  }
  if (patch.settings) {
    const settings = { ...patch.settings }
    if (settings.systemPromptOverride !== undefined) {
      settings.systemPromptOverride = validateAgentSystemPrompt(settings.systemPromptOverride)
    }
    if (settings.systemPrompt !== undefined && settings.systemPrompt !== null) {
      if (typeof settings.systemPrompt !== "string") throw new Error("Некорректное дополнение к промпту")
    }
    // ARCH7 §2.6: синтаксис правил доступа проверяется при сохранении (null — сброс).
    if (settings.permissions !== undefined) settings.permissions = validatePermissionRules(settings.permissions)
    // ARCH7 §2.6 (7.6): хуки проекта проверяются при сохранении (null — сброс).
    if (settings.hooks !== undefined) settings.hooks = validateProjectHooks(settings.hooks)
    // S21, Д16: методики проекта (живой A/B) проверяются при сохранении:
    // неизвестное имя → 400 (опечатка не должна «включать» несуществующее).
    if (settings.experiments !== undefined) settings.experiments = validateProjectExperiments(settings.experiments)
    p.settings = { ...p.settings, ...settings }
  }
  saveProjects(projects)
  return p
}

export interface DeleteProjectResult {
  /** Директорию надо убрать из allowedDirectories (решает вызывающий API-слой). */
  shouldRemoveDir: boolean
  dir: string
}

/**
 * Удаляет проект и его чаты. Решение про директорию возвращается вызывающему:
 * store не трогает конфиг хаба, чтобы файловое хранилище не тянуло за собой
 * перезапуск MCP-серверов (это ответственность API-слоя с manager'ом).
 *
 * Директория НЕ убирается в двух случаях:
 * 1) её использует другой проект — у него доступ должен остаться;
 * 2) она была в списке до создания проекта (dirWasPreexisting) — не мы дали
 *    этот доступ, не нам его и отбирать.
 */
export function deleteProject(id: string): DeleteProjectResult {
  const projects = listProjects()
  const p = projects.find((x) => x.id === id)
  if (!p) throw new Error(`проект не найден: ${id}`)
  const rest = projects.filter((x) => x.id !== id)
  saveProjects(rest)

  // Чаты и загрузки проекта удаляются вместе с ним.
  for (const c of listChatSummaries(id)) {
    try {
      removeChatData(chatFile(c.id))
      removeChatPages(c.id)
      removeRequests(c.id)
      removeToolActions(c.id)
      fs.rmSync(uploadsDir(c.id), { recursive: true, force: true })
    } catch {
      // Битый файл чата не должен блокировать удаление проекта.
    }
  }

  const usedByOther = rest.some((x) => x.dir === p.dir)
  return { shouldRemoveDir: !p.dirWasPreexisting && !usedByOther, dir: p.dir }
}

// ---------------------------------------------------------------------------
// Чаты
// ---------------------------------------------------------------------------

export function listChatSummaries(projectId: string): AgentChatSummary[] {
  let files: string[]
  try {
    files = fs.readdirSync(chatsDir()).filter((f) => f.endsWith(".json"))
  } catch {
    return []
  }
  const out: AgentChatSummary[] = []
  for (const f of files) {
    const index = chatPageIndex(f.slice(0, -5), () => getChat(f.slice(0, -5)))
    const chat = index?.chat
    if (!chat || chat.projectId !== projectId) continue
    out.push({
      id: chat.id,
      projectId: chat.projectId,
      title: chat.title,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      messageCount: index!.total,
      runStatus: chat.runStatus ?? "idle",
    })
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

/**
 * Чинит записи, где ход уже не идёт, а шаги остались «в работе».
 *
 * Такие чаты остались от версий без закрытия задач в finishRun и от падений
 * процесса посреди хода. Правка на чтении, а не разовый скрипт: файлы чатов
 * живут у заказчика и переносятся между запусками.
 */
function healStaleTasks(chat: AgentChat): AgentChat {
  if ((chat.runStatus ?? "idle") !== "idle" || !chat.tasks?.length) return chat
  for (const t of chat.tasks) {
    if (t.status === "in-progress") {
      t.status = "stalled"
      t.durationMs = t.durationMs ?? (t.startedAt != null ? Math.max(0, chat.updatedAt - t.startedAt) : 0)
      t.stalledReason = t.stalledReason ?? "ход завершён без отметки о выполнении"
    } else if (t.status === "todo") {
      t.status = "stalled"
      t.stalledReason = t.stalledReason ?? "шаг не начат"
    }
  }
  // ТЗ-АРХ-3 (P1-4): функция ЧИСТАЯ — правит только объект в памяти.
  // Прежний writeChatData внутри getChat() (функции ЧТЕНИЯ) писал на диск
  // без блокировок и менял mtime файла на каждый GET; реальная фиксация —
  // в recoverAbandonedChat / ближайшей записи через ChatRepository.
  return chat
}

/** Единое восстановление для списка и открытого чата, без повторного запуска инструментов.
 * ТЗ-АРХ-3 (P1-4): запись — СИНХРОННОЙ транзакцией chatRepository()
 * (владение "system"); прямых writeChatData из функций чтения больше нет. */
export function recoverAbandonedChat(chatId: string): boolean {
  const current = getChat(chatId)
  if (!current || !["running", "awaiting-confirm"].includes(current.runStatus ?? "idle")) return false
  return chatRepository().transaction(chatId, "system", chat => {
    let warning = ""
    let uncertain = false
    try {
      const actions = recoverToolActions(chatId, chat.activeRunId)
      const savedCalls = [...(chat.turnCheckpoint?.records ?? []), ...chat.messages.flatMap(m => m.role === "assistant" ? m.toolCalls ?? [] : [])]
      for (const action of actions) if (!action.verification && !savedCalls.some(record => record.callId === action.callId)) requireToolActionVerification(chatId,action.runId,action.callId)
      uncertain = actions.some(action => !action.verification && (action.status !== "completed" || !savedCalls.some(record => record.callId === action.callId)))
      if (actions.length) warning = ` Вызовы ${actions.slice(0, 3).map((action) => action.name).join(", ")}${actions.length > 3 ? ` и ещё ${actions.length - 3}` : ""} могли изменить данные; проверьте результат до повторного запуска.`
    } catch { uncertain = true; warning = " Журнал инструментов недоступен; проверьте последние действия до повторного запуска." }
    // ARCH6 §3.3: продолжение после аварии — переход машины цели (CRASH_RECOVERED).
    updateGoal(chat, { type: "CRASH_RECOVERED", continueAcrossTurns: completionSpecOf(modeOf(chat)).continueAcrossTurns, uncertain })
    if (chat.turnCheckpoint) {
      chat.messages.push({role:"assistant",text:chat.turnCheckpoint.text,toolCalls:chat.turnCheckpoint.records,tokenUsage:chat.turnCheckpoint.tokenUsage ? {...chat.turnCheckpoint.tokenUsage,inputIncomplete:true,outputIncomplete:true} : undefined,at:Date.now()})
      delete chat.turnCheckpoint
    }
    chat.runStatus = "idle"
    delete chat.activeRunId
    chat.messages.push({ role: "system-note", text: `Ход был прерван аварийно (сбой или перезапуск сервера). Статус сброшен.${warning} Можно продолжать после проверки состояния проекта.`, at: Date.now() })
    healStaleTasks(chat)
    return true
  })?.result ?? false
}

export function getChat(chatId: string): AgentChat | null {
  const chat = readChatData(chatFile(chatId))
  return chat ? healStaleTasks(chat) : null
}

export function getChatPage(chatId: string, limit = 50, start?: number) {
  return readChatPage(chatId, () => getChat(chatId), limit, start)
}
export function getChatMetadata(chatId: string) {
  return chatPageIndex(chatId, () => getChat(chatId))?.chat ?? null
}

/**
 * Снимок активности всех чатов для индикаторов сайдбара.
 *
 * `isLive` — предикат реестра идущих ходов (передаёт вызывающий, чтобы store
 * не зависел от сессионного слоя). Статус «running» без живого цикла считаем
 * протухшим: после перезапуска процесса файл остаётся с «running», и без
 * сверки папка проекта крутила бы спиннер вечно. «awaiting-confirm» живёт
 * между перезапусками законно — там ждут человека, а не модель.
 */
export function collectActivity(isLive: (chatId: string) => boolean): AgentActivitySnapshot {
  const snapshot: AgentActivitySnapshot = { projects: {}, chats: {} }
  let files: string[]
  try {
    files = fs.readdirSync(chatsDir()).filter((f) => f.endsWith(".json"))
  } catch {
    return snapshot
  }

  for (const f of files) {
    const raw = getChatMetadata(f.slice(0, -5))
    if (!raw) continue
    let chat = raw

    const stored = chat.runStatus ?? "idle"
    const status: ChatRunStatus =
      stored === "running" || stored === "awaiting-confirm" ? (isLive(chat.id) ? stored : "idle") : stored
    // «running» без живого цикла — след от падения процесса. Записываем idle
    // на диск и подчищаем шаги: иначе такой чат навсегда останется «в работе»
    // в списках, а healStaleTasks его не тронет (он смотрит только на idle).
    if (stored !== "idle" && status === "idle") {
      recoverAbandonedChat(chat.id)
      const full = getChat(chat.id)
      if (full) {
        chat = full
        writeChatPages(chat as AgentChat)
      }
    }
    if (status === "idle") continue

    const tasks = chat.tasks ?? []
    const current = tasks.find((t) => t.status === "in-progress")
    snapshot.chats[chat.id] = {
      chatId: chat.id,
      projectId: chat.projectId,
      runStatus: status,
      tasksDone: tasks.filter((t) => t.status === "done").length,
      tasksTotal: tasks.length,
      currentTask: current?.text,
      currentTaskStartedAt: current?.startedAt,
    }

    const agg = (snapshot.projects[chat.projectId] ??= { running: 0, awaitingConfirm: 0 })
    if (status === "running") agg.running += 1
    else agg.awaitingConfirm += 1
  }

  return snapshot
}

/** Результат поиска по содержимому чатов (все проекты). */
export interface ChatSearchHit {
  chatId: string
  projectId: string
  projectName: string
  title: string
  updatedAt: number
  /** Фрагмент первого совпадения в сообщениях; null — совпал только заголовок. */
  snippet: string | null
  /** Сколько сообщений чата содержат запрос. */
  matchCount: number
}

/** Обрезает текст вокруг совпадения до компактного сниппета для списка. */
function makeSnippet(text: string, index: number, queryLen: number): string {
  const CONTEXT = 40
  const start = Math.max(0, index - CONTEXT)
  const end = Math.min(text.length, index + queryLen + CONTEXT)
  // Не рвём слова на границах, где это дёшево: двигаемся до пробела.
  let s = text.slice(start, end).replace(/\s+/g, " ").trim()
  if (start > 0) s = "…" + s
  if (end < text.length) s = s + "…"
  return s
}

/**
 * Полнотекстовый поиск по чатам ВСЕХ проектов: заголовок + текст сообщений.
 *
 * Линейное чтение всех файлов чатов сознательно без индекса: объёмы — десятки
 * чатов на JSON-файлах (см. шапку модуля), а поиск дёргается точечно из
 * сайдбара с дебаунсом. Регистронезависимо; служебные роли (system-note)
 * участвуют — упоминание могло остаться только в заметке.
 */
export function searchChats(query: string, limit = 30): ChatSearchHit[] {
  const q = query.trim().toLowerCase()
  if (!q) return []

  const projectNames = new Map(listProjects().map((p) => [p.id, p.name]))

  let files: string[]
  try {
    files = fs.readdirSync(chatsDir()).filter((f) => f.endsWith(".json"))
  } catch {
    return []
  }

  const hits: ChatSearchHit[] = []
  for (const f of files) {
    const chat = readChatData(path.join(chatsDir(), f))
    if (!chat) continue

    const titleMatch = chat.title.toLowerCase().includes(q)
    let snippet: string | null = null
    let matchCount = 0
    for (const m of chat.messages) {
      // AgentMessage — union: у confirm-request и подобных текста нет.
      const text = "text" in m && typeof m.text === "string" ? m.text : ""
      const idx = text.toLowerCase().indexOf(q)
      if (idx === -1) continue
      matchCount += 1
      if (snippet === null) snippet = makeSnippet(text, idx, q.length)
    }
    if (!titleMatch && matchCount === 0) continue

    hits.push({
      chatId: chat.id,
      projectId: chat.projectId,
      projectName: projectNames.get(chat.projectId) ?? "без проекта",
      title: chat.title,
      updatedAt: chat.updatedAt,
      snippet,
      matchCount,
    })
  }

  // Свежие сверху — как в списке чатов; лимит защищает ответ от разбухания.
  hits.sort((a, b) => b.updatedAt - a.updatedAt)
  return hits.slice(0, limit)
}

export function createChat(projectId: string): AgentChat {
  const project = getProject(projectId)
  if (!project) throw new Error(`проект не найден: ${projectId}`)
  const now = Date.now()
  const chat: AgentChat = {
    id: newId("ac"),
    projectId,
    title: "Новый чат",
    tokenEconomy: readTokenEconomyProfile().defaultEnabled,
    createdAt: now,
    updatedAt: now,
    messages: [],
    runStatus: "idle",
  }
  persistChatToDisk(chat)
  return chat
}

/**
 * ТЗ-АРХ-2 (§3.3): запись чата на диск — ВНУТРЕННЯЯ функция уровня хранилища.
 * Публичный saveChat удалён: единственная внешняя точка записи —
 * ChatRepository (гард R1-saveChat). touchUpdatedAt=false — для фоновых
 * UI-переключателей (browserUrl/tokenEconomy/persistMode), которые не
 * поднимают чат в списке.
 * @internal вызывается только из chat-repository.ts и этого модуля.
 */
export function persistChatToDisk(chat: AgentChat, touchUpdatedAt = true): void {
  const usages = chat.messages.flatMap(message => "tokenUsage" in message && message.tokenUsage ? [message.tokenUsage] : [])
  if (usages.length) chat.tokenUsage = aggregateTurnUsage(usages)
  else delete chat.tokenUsage
  if (touchUpdatedAt) chat.updatedAt = Date.now()
  writeChatData(chatFile(chat.id), chat)
}

/** Единая user-операция записи для сеттеров хранилища (владение «user»,
 * ТЗ-АРХ-3 §3.1.3: СИНХРОННАЯ транзакция; устаревший fallback при занятом
 * чате удалён — mutateSync-очередь и потерянные правки невозможны). */
function mutateUserChat(chatId: string, mutate: (chat: AgentChat) => void, opts?: { touchUpdatedAt?: boolean }): AgentChat {
  const applied = chatRepository().transaction(chatId, "user", chat => { mutate(chat); return undefined }, opts)
  if (applied) return applied.chat
  throw new Error(`чат не найден: ${chatId}`)
}

export function deleteChat(chatId: string): void {
  invalidateContextJournal(chatId)
  removeChatData(chatFile(chatId))
  fs.rmSync(uploadsDir(chatId), { recursive: true, force: true })
  removeChatPages(chatId)
  removeRequests(chatId)
  removeToolActions(chatId)
  removeEconomyData(chatId)
  fs.rmSync(path.join(getHubHome(),'agent','artifacts',chatId),{recursive:true,force:true})
  fs.rmSync(path.join(getHubHome(),'agent','context',chatId),{recursive:true,force:true})
}

export function renameChat(chatId: string, title: string): AgentChat {
  const chat = getChat(chatId)
  if (!chat) throw new Error(`чат не найден: ${chatId}`)
  const t = title.trim()
  if (!t) throw new Error("название чата пустое")
  return mutateUserChat(chatId, chat => { chat.title = t })
}

/** Пин модели чата: «providerId/modelId», null/«auto» — вернуть авто-выбор пула. */
export function setChatModel(chatId: string, model: string | null): AgentChat {
  const chat = getChat(chatId)
  if (!chat) throw new Error(`чат не найден: ${chatId}`)
  const m = model?.trim()
  const selected = !m || m === "auto" ? undefined : m
  return mutateUserChat(chatId, chat => {
    if (chat.model !== selected) delete chat.reasoningEffort
    if (!m || m === "auto") delete chat.model
    else chat.model = m
  })
}

/**
 * Тумблер «Добиваться окончания». Пишется мимо saveChat (без поднятия чата
 * в списке): его можно щёлкать во время работы модели, и идущий ход читает
 * значение живьём — переключение действует немедленно, а не со следующего
 * сообщения.
 */
export function setChatTokenEconomy(chatId: string, on: boolean, pins?: string[]): AgentChat {
  const chat = getChat(chatId)
  if (!chat) throw new Error("Чат не найден")
  return mutateUserChat(chatId, chat => {
    chat.tokenEconomy = on
    if (pins) chat.economyPins = [...new Set(pins)].slice(0, 2000)
  }, { touchUpdatedAt: false })
}

export function setChatRequestExclusions(chatId: string, keys: string[]): void {
  const chat = getChat(chatId)
  if (!chat) throw new Error('Чат не найден')
  mutateUserChat(chatId, chat => {
    if (JSON.stringify(chat.requestExclusions ?? []) === JSON.stringify(keys)) return
    chat.requestExclusions = keys
  }, { touchUpdatedAt: false })
}

export function setChatPersistMode(chatId: string, on: boolean): AgentChat {
  const chat = getChat(chatId)
  if (!chat) throw new Error(`чат не найден: ${chatId}`)
  return mutateUserChat(chatId, chat => {
    if (on) chat.persistMode = true
    else {
      delete chat.persistMode
      // Выключение — конец слежки: отметка «yes, подтверждено» и счётчик
      // авто-пинков сбрасываются (normalizeUserToggles в ChatRepository),
      // чтобы следующее включение начало заново.
    }
  }, { touchUpdatedAt: false })
}

/** Автозаголовок из первого сообщения: первая строка, до 60 символов. */
export function titleFromText(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? ""
  if (!line) return "Новый чат"
  return line.length > 60 ? line.slice(0, 57) + "…" : line
}

export function appendMessage(chatId: string, msg: AgentMessage, requestId?: string): AgentChat {
  const chat = getChat(chatId)
  if (!chat) throw new Error(`чат не найден: ${chatId}`)
  return mutateUserChat(chatId, chat => {
    if (requestId && chat.requestIds?.includes(requestId)) return
    if (requestId) chat.requestIds = [...(chat.requestIds ?? []), requestId].slice(-64)
    chat.messages.push(msg)
    if (chat.title === "Новый чат" && msg.role === "user") {
      chat.title = titleFromText(msg.text)
    }
  })
}

/**
 * Обрезает историю с fromIndex (включительно) до конца — «чистка контекста»:
 * удаление сообщения пользователя убирает и всё, что модель ответила после,
 * иначе история осталась бы бессвязной (ответы без вопроса).
 *
 * Файлы вложений удалённых сообщений с диска не подчищаются сознательно:
 * это дешёвые файлы в uploads/<chatId>/, целиком удаляемые вместе с чатом,
 * а выискивание «осиротевших» имён не стоит риска задеть живое вложение.
 */
export function truncateMessages(chatId: string, fromIndex: number): AgentChat {
  const chat = getChat(chatId)
  if (!chat) throw new Error(`чат не найден: ${chatId}`)
  if (!Number.isInteger(fromIndex) || fromIndex < 0) throw new Error(`индекс вне истории: ${fromIndex}`)
  return mutateUserChat(chatId, chat => {
    if (fromIndex >= chat.messages.length) throw new Error(`индекс вне истории: ${fromIndex}`)
    chat.messages = chat.messages.slice(0, fromIndex)
    // Список задач принадлежал удалённым ходам: оставить его — значит показывать
    // прогресс контекста, которого больше нет.
    delete chat.tasks
  })
}

/** Delete exactly the requested range; assistant tool records stay with their message. */
export function deleteMessages(chatId: string, index: number, mode: import("./types").MessageDeleteMode): AgentChat {
  const chat = getChat(chatId)
  if (!chat) throw new Error(`чат не найден: ${chatId}`)
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("Некорректный индекс сообщения")
  if (!["current", "following", "previous"].includes(mode)) throw new Error("Некорректный режим удаления")
  return mutateUserChat(chatId, chat => {
    if (index >= chat.messages.length) throw new Error("Некорректный индекс сообщения")
    chat.messages = mode === "following" ? chat.messages.slice(0, index)
      : mode === "previous" ? chat.messages.slice(index + 1)
      : chat.messages.filter((_, i) => i !== index)
    delete chat.tasks
    delete chat.turnCheckpoint
    // A scheduled continuation must not recreate history immediately after deletion.
    updateGoal(chat, { type: "HISTORY_EDITED", continueAcrossTurns: completionSpecOf(modeOf(chat)).continueAcrossTurns })
  })
}

/**
 * Правка сообщения пользователя: новый текст, отфильтрованные вложения и
 * обрезка всего, что было после, — ответы модели на старую формулировку
 * не имеют смысла для новой (клиент после правки перезапускает ход).
 *
 * `keepAttachments` — имена вложений, которые остаются; метаданные при этом
 * берутся из исходного сообщения (клиентским данным не доверяем).
 * `addAttachments` — новые вложения, уже пропущенные вызывающим кодом через
 * sanitizeAttachments (роут); дубликаты по имени с оставленными отсекаются.
 */
export function editUserMessage(
  chatId: string,
  index: number,
  text: string,
  keepAttachments: string[],
  addAttachments: AgentAttachment[] = [],
): AgentChat {
  // ТЗ-АРХ-2 (§3.3): лента и user-поля — через ChatRepository (владение "user").
  return mutateUserChat(chatId, chat => {
  const msg = chat.messages[index]
  if (!msg || msg.role !== "user") throw new Error(`по индексу ${index} нет сообщения пользователя`)

  const keep = new Set(keepAttachments)
  const kept = (msg.attachments ?? []).filter((a) => keep.has(a.name))
  const keptNames = new Set(kept.map((a) => a.name))
  const attachments = [...kept, ...addAttachments.filter((a) => !keptNames.has(a.name))]
  const newText = text.trim()
  if (!newText && attachments.length === 0) {
    throw new Error("сообщение станет пустым — удалите его целиком")
  }

  const oldText = msg.text
  msg.text = newText
  msg.attachments = attachments.length ? attachments : undefined
  // Устаревшее поле images после правки не сохраняем: normalizeAttachments
  // поднимал его только для чтения старых чатов, а правка — это новая запись.
  delete msg.images
  chat.messages = chat.messages.slice(0, index + 1)
  delete chat.tasks

  // Автозаголовок следует за первой репликой; вручную переименованный чат
  // (title не совпадает с производным от старого текста) не трогаем.
  const firstUserIdx = chat.messages.findIndex((m) => m.role === "user")
  if (index === firstUserIdx && chat.title === titleFromText(oldText)) {
    chat.title = titleFromText(newText)
  }
  })
}
