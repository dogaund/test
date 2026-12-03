/**
 * Coding Agent, задача 1: проекты, чаты, синк разрешённых директорий.
 *
 * Контракт из ТЗ: создание проекта добавляет его папку в allowedDirectories,
 * удаление — убирает, НО не убирает в двух случаях: папка была в списке до
 * создания (dirWasPreexisting) либо её использует другой проект.
 */
import { describe, it, expect, beforeEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  createProject,
  createChat,
  appendMessage,
  deleteProject,
  getChat,
  listChatSummaries,
  listProjects,
  renameChat,
  titleFromText,
  updateProject,
  validateProjectDir,
} from "@/lib/mcp-hub/agent/store"
import { ensureDirAllowed, removeDirAllowed, type DirSyncManager } from "@/lib/mcp-hub/agent/dir-sync"
import { readConfig, readSettings, writeAllowedDirectories, writeTokenEconomy } from "@/lib/mcp-hub/config"
import { resolveTokenEconomy } from "@/lib/mcp-hub/agent/token-economy-settings"
import { getHubHome } from "@/lib/mcp-hub/cache-dir"
import { fileSettingsPort } from "@/lib/mcp-hub/settings-port"

/** Фейковый менеджер: фиксирует вызовы, серверы не трогает. */
function fakeManager() {
  const calls: { set: string[][]; restarts: string[] } = { set: [], restarts: [] }
  const m: DirSyncManager = {
    // ARCH7 7.5: сеттера-зеркала нет — синк пишет список в настройки, хаб
    // читает снимок, а реакция фиксирует факт смены (здесь — записанный список).
    settings: () => fileSettingsPort.snapshot(),
    async applySettingsChange(keys) {
      if (keys.includes("allowedDirectories")) calls.set.push([...readConfig().allowedDirectories])
    },
    async restartServersUsingPlaceholders(_p, reason) {
      calls.restarts.push(reason)
      return []
    },
  }
  return { m, calls }
}

function tmpProjectDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-proj-"))
}

/** Полный цикл создания, как его делает API: валидация → синк → запись. */
async function createViaApiFlow(name: string, dir: string, m: DirSyncManager) {
  validateProjectDir(dir)
  const { wasPreexisting } = await ensureDirAllowed(dir, m)
  return createProject({ name, dir, dirWasPreexisting: wasPreexisting })
}

beforeEach(() => {
  // Чистый лист: свои файлы агента и известный список директорий.
  fs.rmSync(path.join(getHubHome(), "agent"), { recursive: true, force: true })
  writeAllowedDirectories([process.cwd()])
})

describe("проекты агента и синк директорий", () => {
  it("создание проекта добавляет папку в allowedDirectories и перезапускает серверы", async () => {
    const dir = tmpProjectDir()
    const { m, calls } = fakeManager()
    const p = await createViaApiFlow("Мой проект", dir, m)

    expect(p.dirWasPreexisting).toBe(false)
    expect(readConfig().allowedDirectories).toContain(dir)
    expect(calls.set.length).toBe(1)
    expect(calls.restarts.length).toBe(1)
    expect(listProjects().map((x) => x.id)).toContain(p.id)
  })

  it("удаление проекта убирает папку из списка", async () => {
    const dir = tmpProjectDir()
    const { m } = fakeManager()
    const p = await createViaApiFlow("Врем", dir, m)

    const { shouldRemoveDir } = deleteProject(p.id)
    expect(shouldRemoveDir).toBe(true)
    await removeDirAllowed(dir, m)
    expect(readConfig().allowedDirectories).not.toContain(dir)
  })

  it("НЕ убирает папку, если она была в списке до создания проекта", async () => {
    const dir = tmpProjectDir()
    writeAllowedDirectories([process.cwd(), dir])
    const { m, calls } = fakeManager()
    const p = await createViaApiFlow("Существующая", dir, m)

    // Папка уже была — синк ничего не делал.
    expect(p.dirWasPreexisting).toBe(true)
    expect(calls.restarts.length).toBe(0)

    const { shouldRemoveDir } = deleteProject(p.id)
    expect(shouldRemoveDir).toBe(false)
    expect(readConfig().allowedDirectories).toContain(dir)
  })

  it("НЕ убирает папку, пока её использует другой проект", async () => {
    const dir = tmpProjectDir()
    const { m } = fakeManager()
    const p1 = await createViaApiFlow("Первый", dir, m)
    const p2 = await createViaApiFlow("Второй", dir, m)
    // Второй проект видит папку уже в списке — это и защищает её при его удалении.
    expect(p2.dirWasPreexisting).toBe(true)

    // Удаление первого: папку держит второй проект.
    const r1 = deleteProject(p1.id)
    expect(r1.shouldRemoveDir).toBe(false)

    // Теперь второй — но он создан, когда папка уже была в списке
    // (положил её первый), так что и он её не забирает. Консервативно:
    // лучше лишняя разрешённая папка, чем внезапно отобранный доступ.
    const r2 = deleteProject(p2.id)
    expect(r2.shouldRemoveDir).toBe(false)
  })

  it("несуществующая папка отклоняется ДО записи в конфиг", async () => {
    const ghost = path.join(os.tmpdir(), "agent-no-such-dir-" + Date.now())
    expect(() => validateProjectDir(ghost)).toThrow(/не существует/)
    expect(readConfig().allowedDirectories).not.toContain(ghost)
  })

  it("относительный путь отклоняется", () => {
    expect(() => validateProjectDir("relative/path")).toThrow(/абсолютным/)
  })

  it("настройки проекта обновляются частично", async () => {
    const dir = tmpProjectDir()
    const { m } = fakeManager()
    const p = await createViaApiFlow("Настройки", dir, m)
    const upd = updateProject(p.id, { settings: { poolMode: "router" } })
    expect(upd.settings.poolMode).toBe("router")
    // Остальные настройки не затёрты.
    expect(upd.settings.confirmMode).toBe("dangerous")
  })
})

describe("чаты агента", () => {
  it("чат создаётся, сообщения дописываются, заголовок — из первого сообщения", async () => {
    const dir = tmpProjectDir()
    const { m } = fakeManager()
    const p = await createViaApiFlow("Чаты", dir, m)
    const chat = createChat(p.id)
    expect(chat.title).toBe("Новый чат")
    // Ревью c4 (P0-3): экономия по умолчанию ВЫКЛЮЧЕНА (ТЗ(11) «Не делать»,
    // матрицы циклов 2/4 выгоды не показали). Включается явно в чате.
    expect(chat.tokenEconomy).toBe(false)
    expect(getChat(chat.id)?.tokenEconomy).toBe(false)

    appendMessage(chat.id, { role: "user", text: "Почини сборку\nподробности ниже", at: Date.now() })
    const loaded = getChat(chat.id)
    expect(loaded?.title).toBe("Почини сборку")
    expect(loaded?.messages.length).toBe(1)

    const list = listChatSummaries(p.id)
    expect(list.length).toBe(1)
    expect(list[0]?.messageCount).toBe(1)
  })

  it("новый режим по умолчанию не меняет старые чаты и учитывает сохранённый выбор пользователя", () => {
    const previous = readSettings().tokenEconomy
    try {
      const project = createProject({ name: "Режимы", dir: tmpProjectDir(), dirWasPreexisting: false })
      writeTokenEconomy({ ...resolveTokenEconomy(), defaultEnabled: false })
      const quality = createChat(project.id)
      expect(quality.tokenEconomy).toBe(false)
      writeTokenEconomy({ ...resolveTokenEconomy(), defaultEnabled: true })
      expect(createChat(project.id).tokenEconomy).toBe(true)
      expect(getChat(quality.id)?.tokenEconomy).toBe(false)
    } finally {
      writeTokenEconomy(previous ?? resolveTokenEconomy())
    }
  })

  it("переименование и длинные заголовки", async () => {
    const dir = tmpProjectDir()
    const { m } = fakeManager()
    const p = await createViaApiFlow("Имена", dir, m)
    const chat = createChat(p.id)
    renameChat(chat.id, "  Ручное имя  ")
    expect(getChat(chat.id)?.title).toBe("Ручное имя")

    const long = titleFromText("а".repeat(100))
    expect(long.length).toBeLessThanOrEqual(60)
    expect(long.endsWith("…")).toBe(true)
  })

  it("удаление проекта удаляет его чаты", async () => {
    const dir = tmpProjectDir()
    const { m } = fakeManager()
    const p = await createViaApiFlow("С чатами", dir, m)
    const chat = createChat(p.id)
    deleteProject(p.id)
    expect(getChat(chat.id)).toBeNull()
    expect(listChatSummaries(p.id).length).toBe(0)
  })

  it("подстановка пути в id чата отбивается", () => {
    expect(() => getChat("../../etc/passwd")).toThrow(/недопустимый id/)
  })
})
