/**
 * ARCH5 §4.2: временный проект + чат для сессионных тестов вместо ~20 копий
 * `setup()`. Шаги и их порядок — как в заменённых копиях:
 * mkdtemp → (track) → файлы → createProject → updateProject(settings) →
 * createChat → (флаги чата + persistChatToDisk) → (сообщение пользователя).
 * createChat не зависит от настроек проекта, поэтому порядок
 * updateProject/createChat на результат не влияет.
 *
 * Возвращает ИСХОДНЫЕ объекты createProject/createChat (снимки на момент
 * создания), как и прежние копии.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { appendMessage, createChat, createProject, getChat, persistChatToDisk, updateProject } from "@/lib/mcp-hub/agent/store"
import type { AgentChat, AgentProject, AgentProjectSettings } from "@/lib/mcp-hub/agent/types"

export interface TestChatOptions {
  /** Префикс каталога в os.tmpdir(). */
  prefix: string
  /** Имя проекта (по умолчанию «Тест»). */
  name?: string
  /** Каталог добавляется в этот список (уборка файла в afterEach). */
  track?: string[]
  /** Файлы проекта (путь относительно корня → текст). */
  files?: Record<string, string>
  /** Настройки проекта: объект или функция от свежего проекта; undefined — без updateProject. */
  settings?: Partial<AgentProjectSettings> | ((project: AgentProject) => Partial<AgentProjectSettings>)
  /** Флаги чата: задан объект — чат перечитывается, флаги ставятся, чат записывается. */
  flags?: { persist?: boolean; plan?: boolean }
  /** Первое сообщение пользователя. */
  userText?: string
}

export interface TestChat {
  dir: string
  project: AgentProject
  chat: AgentChat
}

export function createTestChat(opts: TestChatOptions): TestChat {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix))
  opts.track?.push(dir)
  for (const [rel, text] of Object.entries(opts.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  const project = createProject({ name: opts.name ?? "Тест", dir, dirWasPreexisting: false })
  const settings = typeof opts.settings === "function" ? opts.settings(project) : opts.settings
  if (settings) updateProject(project.id, { settings })
  const chat = createChat(project.id)
  if (opts.flags) {
    const live = getChat(chat.id)!
    if (opts.flags.persist) live.persistMode = true
    if (opts.flags.plan) live.planMode = true
    persistChatToDisk(live)
  }
  if (opts.userText !== undefined) appendMessage(chat.id, { role: "user", text: opts.userText, at: Date.now() })
  return { dir, project, chat }
}
