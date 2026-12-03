/**
 * Источник типа `plugin` (ТЗ п.1.1b): JS-модуль с произвольной логикой,
 * работающий в процессе хаба — как встроенные native-tools/bash-tool.
 *
 * Плагин — папка в `.mcp-hub/plugins/<имя>/` с обязательным `plugin.mjs`
 * (default-экспорт definePlugin({...})) и `manifest.json` (имя/версия/описание).
 *
 * - Загрузка через динамический import() с cache-busting query — правка файла
 *   + кнопка «перезагрузить» подхватывает изменения без рестарта хаба.
 * - Ошибка загрузки/выполнения изолируется: источник получает статус error,
 *   остальные не страдают (try/catch вокруг всего).
 * - ctx — единственная дверь к возможностям хаба; прямого доступа к manager нет.
 */

import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { getHubHome } from "../cache-dir"
import type { ToolInfo } from "../types"

/** Контекст, передаваемый плагину (стабильный API, ТЗ п.1.1b). */
export interface PluginContext {
  /** Отмена текущего вызова (init/dispose вызываются без сигнала). */
  signal?: AbortSignal
  /** Корень проекта (cwd хаба). */
  projectDir: string
  /** Домашний каталог хаба (.mcp-hub). */
  hubDir: string
  /** Логгер плагина — пишет в журнал хаба с префиксом источника. */
  log: (message: string) => void
  /** fetch процесса хаба. */
  fetch: typeof fetch
  /** Чтение файла в разрешённых директориях (utf-8). */
  readFile: (filePath: string) => Promise<string>
}

export interface PluginToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  execute: (args: Record<string, unknown>, ctx: PluginContext) => Promise<unknown> | unknown
}

export interface PluginDefinition {
  name: string
  tools: PluginToolDef[]
  init?: (ctx: PluginContext) => Promise<void> | void
  dispose?: () => Promise<void> | void
}

/**
 * Хелпер контракта: плагин может импортировать definePlugin из шаблона, но
 * обязан лишь структурно соответствовать PluginDefinition (проверка ниже).
 */
export function definePlugin(definition: PluginDefinition): PluginDefinition {
  return definition
}

export function pluginsRootDir(): string {
  return path.join(getHubHome(), "plugins")
}

/** Загруженный и валидированный плагин. */
export interface LoadedPlugin {
  definition: PluginDefinition
  manifest: { name?: string; version?: string; description?: string }
  dir: string
  loadedAt: number
}

function isValidDefinition(value: unknown): value is PluginDefinition {
  const def = value as Partial<PluginDefinition>
  if (!def || typeof def !== "object") return false
  if (typeof def.name !== "string" || def.name.trim() === "") return false
  if (!Array.isArray(def.tools) || def.tools.length === 0) return false
  return def.tools.every(
    (t) =>
      t &&
      typeof t === "object" &&
      typeof (t as PluginToolDef).name === "string" &&
      typeof (t as PluginToolDef).execute === "function",
  )
}

/**
 * Загружает плагин из папки. Бросает с понятным текстом — вызывающий
 * (manager) переводит источник в статус error, не трогая остальные.
 */
export async function loadPlugin(pluginPath: string): Promise<LoadedPlugin> {
  // Путь принимается относительным (имя папки в plugins/) или абсолютным.
  const dir = path.isAbsolute(pluginPath) ? pluginPath : path.join(pluginsRootDir(), pluginPath)
  const entry = path.join(dir, "plugin.mjs")
  if (!fs.existsSync(entry)) {
    throw new Error(`Не найден входной модуль ${entry}`)
  }
  let manifest: LoadedPlugin["manifest"] = {}
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf-8")) as LoadedPlugin["manifest"]
  } catch {
    // manifest опционален для загрузки — нужен только UI.
  }
  // Cache-busting query: Node кэширует ESM-модули по URL, поэтому повторный
  // import того же пути вернул бы СТАРЫЙ код. Свежий query = свежий модуль.
  const moduleUrl = `${pathToFileURL(entry).href}?t=${Date.now()}`
  let mod: { default?: unknown }
  try {
    mod = (await import(/* webpackIgnore: true */ moduleUrl)) as { default?: unknown }
  } catch (err) {
    throw new Error(`Модуль не загрузился: ${err instanceof Error ? err.message : String(err)}`)
  }
  const definition = mod.default
  if (!isValidDefinition(definition)) {
    throw new Error(
      "Модуль должен экспортировать default definePlugin({ name, tools: [{ name, execute }] }) — структура не совпала",
    )
  }
  return { definition, manifest, dir, loadedAt: Date.now() }
}

/** ToolInfo плагина — подаются в manager тем же путём, что тулы MCP. */
export function buildPluginTools(plugin: LoadedPlugin): ToolInfo[] {
  return plugin.definition.tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown>,
  }))
}

const TEMPLATE_PLUGIN_MJS = `/**
 * Шаблон плагина MCP Hub. Отредактируйте tools и нажмите «перезагрузить» в UI.
 * Контракт: default-экспорт объекта { name, tools: [{ name, description,
 * inputSchema, execute(args, ctx) }] }. ctx: { projectDir, hubDir, log, fetch, readFile }.
 */
export default {
  name: "NAME",
  tools: [
    {
      name: "hello",
      description: "Пример инструмента: возвращает приветствие",
      inputSchema: {
        type: "object",
        properties: {
          who: { type: "string", description: "Кого поприветствовать", default: "мир" },
        },
      },
      async execute(args, ctx) {
        ctx.log("hello вызван")
        const who = typeof args.who === "string" && args.who ? args.who : "мир"
        return { content: [{ type: "text", text: "Привет, " + who + "!" }] }
      },
    },
  ],
}
`

/** Создаёт папку плагина из шаблона (кнопка «создать из шаблона», ТЗ п.1.1b). */
export function createPluginFromTemplate(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
    throw new Error(`Некорректное имя плагина "${name}": строчные латинские буквы, цифры, дефис`)
  }
  const dir = path.join(pluginsRootDir(), name)
  if (fs.existsSync(path.join(dir, "plugin.mjs"))) {
    throw new Error(`Плагин "${name}" уже существует (${dir})`)
  }
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "plugin.mjs"), TEMPLATE_PLUGIN_MJS.replace("NAME", name), "utf-8")
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({ name, version: "0.1.0", description: "Мой плагин" }, null, 2) + "\n",
    "utf-8",
  )
  return dir
}
