/**
 * Пользовательские серверы (ТЗ п.1.1): CRUD поверх `.mcp-hub/user-servers.json`.
 *
 * Заводские серверы остаются в mcp-servers.json (read-only для UI); свои живут
 * в отдельном нетрекаемом файле, чтобы обновление кода их не стирало. Итоговый
 * список = заводские + пользовательские (слияние в readConfig).
 *
 * Подстановка ${env:ИМЯ} в env/headers — значение берётся из окружения хаба на
 * момент запуска; отсутствие переменной — ошибка старта с внятным текстом, а не
 * молчаливый пустой токен (ТЗ п.4.5).
 */

import fs from "node:fs"
import path from "node:path"

import { getHubHome } from "../cache-dir"
import type { CliParamSpec, CliToolConfig, ServerConfig, TransportKind } from "../types"

const FILE_VERSION = 1

/** Разрешённые типы транспорта пользовательского сервера. */
const USER_TRANSPORTS: TransportKind[] = ["stdio", "http", "sse", "cli", "plugin"]

export interface UserServersFile {
  version: number
  servers: Record<string, ServerConfig>
}

function userServersFilePath(): string {
  return path.join(getHubHome(), "user-servers.json")
}

/** Имя сервера: латиница/цифры/дефис, 1–64 символа (ТЗ п.3.2). */
function isValidServerName(name: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(name)
}

/** Читает пользовательские серверы; отсутствие/битый файл = пусто. */
// Правка 10 ревью tz13-c3: readUserServers зовётся из readConfig на каждый
// запрос агента — кэшируем разбор по (mtime, size), запись сбрасывает кэш.
let userServersCache: { key: string; value: Record<string, ServerConfig> } | null = null

export function readUserServers(): Record<string, ServerConfig> {
  let key = "missing"
  try {
    const st = fs.statSync(userServersFilePath())
    key = `${userServersFilePath()}:${st.mtimeMs}:${st.size}`
  } catch {
    // файла нет — это тоже кэшируемый результат (пусто)
  }
  if (userServersCache?.key === key) return userServersCache.value
  const value = parseUserServers()
  userServersCache = { key, value }
  return value
}

function parseUserServers(): Record<string, ServerConfig> {
  try {
    const raw = fs.readFileSync(userServersFilePath(), "utf-8")
    const parsed = JSON.parse(raw) as Partial<UserServersFile>
    if (!parsed || typeof parsed !== "object" || typeof parsed.servers !== "object" || !parsed.servers) return {}
    return parsed.servers
  } catch {
    return {}
  }
}

function persist(servers: Record<string, ServerConfig>): void {
  fs.mkdirSync(getHubHome(), { recursive: true })
  const file: UserServersFile = { version: FILE_VERSION, servers }
  fs.writeFileSync(userServersFilePath(), JSON.stringify(file, null, 2) + "\n", "utf-8")
  userServersCache = null
}

/** Ошибка валидации конфига — текст показывается в форме как есть. */
export class UserServerValidationError extends Error {}

function validateCliParam(name: string, spec: CliParamSpec): void {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new UserServerValidationError(`Некорректное имя параметра "${name}" (латиница/цифры/подчёркивание)`)
  }
  if (!["string", "number", "boolean"].includes(spec.type)) {
    throw new UserServerValidationError(`Параметр "${name}": неизвестный тип "${spec.type}"`)
  }
  if (spec.pattern !== undefined) {
    try {
      new RegExp(spec.pattern)
    } catch {
      throw new UserServerValidationError(`Параметр "${name}": некорректное регулярное выражение pattern`)
    }
  }
}

function validateCliTool(tool: CliToolConfig, seen: Set<string>): void {
  if (typeof tool.name !== "string" || !/^[a-z0-9_][a-z0-9_-]{0,63}$/i.test(tool.name)) {
    throw new UserServerValidationError(`Некорректное имя cli-инструмента: "${tool.name ?? ""}"`)
  }
  if (seen.has(tool.name)) throw new UserServerValidationError(`Инструмент "${tool.name}" указан дважды`)
  seen.add(tool.name)
  if (typeof tool.command !== "string" || tool.command.trim() === "") {
    throw new UserServerValidationError(`Инструмент "${tool.name}": не указана команда`)
  }
  if (tool.args !== undefined && (!Array.isArray(tool.args) || tool.args.some((a) => typeof a !== "string"))) {
    throw new UserServerValidationError(`Инструмент "${tool.name}": args должен быть массивом строк`)
  }
  for (const [pname, spec] of Object.entries(tool.params ?? {})) validateCliParam(pname, spec)
  // Каждый {плейсхолдер} в args обязан иметь параметр в params — иначе вызов
  // ушёл бы с неподставленной скобкой, и модель получила бы мусор.
  const known = new Set(Object.keys(tool.params ?? {}))
  for (const arg of tool.args ?? []) {
    for (const m of arg.matchAll(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g)) {
      const key = m[1]
      if (key === "projectDir" || key === "hubDir") continue
      if (!known.has(key)) {
        throw new UserServerValidationError(
          `Инструмент "${tool.name}": плейсхолдер {${key}} не описан в params`,
        )
      }
    }
  }
}

/**
 * Валидирует и нормализует конфиг пользовательского сервера.
 * factoryNames нужен для запрета коллизий имён с заводскими (ТЗ п.1.1).
 */
export function validateUserServer(
  name: string,
  config: Partial<ServerConfig>,
  factoryNames: string[],
  existingUserNames: string[],
  opts: { allowExisting?: boolean } = {},
): ServerConfig {
  if (!isValidServerName(name)) {
    throw new UserServerValidationError(
      `Некорректное имя "${name}": допустимы строчные латинские буквы, цифры и дефис (начинается с буквы/цифры)`,
    )
  }
  if (factoryNames.includes(name)) {
    throw new UserServerValidationError(`Имя "${name}" занято заводским сервером — выберите другое`)
  }
  if (!opts.allowExisting && existingUserNames.includes(name)) {
    throw new UserServerValidationError(`Сервер "${name}" уже существует`)
  }

  const transport: TransportKind = config.transport ?? "stdio"
  if (!USER_TRANSPORTS.includes(transport)) {
    throw new UserServerValidationError(`Неизвестный тип источника: "${transport}"`)
  }

  const out: ServerConfig = {
    command: "",
    transport,
    enabled: config.enabled !== false,
  }

  if (transport === "stdio") {
    if (typeof config.command !== "string" || config.command.trim() === "") {
      throw new UserServerValidationError("Не указана команда запуска")
    }
    out.command = config.command.trim()
    if (config.args !== undefined) {
      if (!Array.isArray(config.args) || config.args.some((a) => typeof a !== "string")) {
        throw new UserServerValidationError("args должен быть массивом строк")
      }
      out.args = config.args
    }
    if (config.cwd !== undefined && config.cwd !== null) {
      if (typeof config.cwd !== "string") throw new UserServerValidationError("cwd должен быть строкой")
      out.cwd = config.cwd
    }
    if (config.env !== undefined) {
      if (typeof config.env !== "object" || config.env === null || Array.isArray(config.env)) {
        throw new UserServerValidationError("env должен быть объектом строк")
      }
      for (const [k, v] of Object.entries(config.env)) {
        if (typeof v !== "string") throw new UserServerValidationError(`env.${k} должен быть строкой`)
      }
      out.env = config.env as Record<string, string>
    }
  } else if (transport === "http" || transport === "sse") {
    if (typeof config.url !== "string" || !/^https?:\/\//.test(config.url.trim())) {
      throw new UserServerValidationError("Укажите корректный URL удалённого MCP (http:// или https://)")
    }
    out.url = config.url.trim()
    if (config.headers !== undefined) {
      if (typeof config.headers !== "object" || config.headers === null || Array.isArray(config.headers)) {
        throw new UserServerValidationError("headers должен быть объектом строк")
      }
      for (const [k, v] of Object.entries(config.headers)) {
        if (typeof v !== "string") throw new UserServerValidationError(`headers.${k} должен быть строкой`)
      }
      out.headers = config.headers as Record<string, string>
    }
  } else if (transport === "cli") {
    if (!Array.isArray(config.tools) || config.tools.length === 0) {
      throw new UserServerValidationError("Для cli-источника нужен хотя бы один инструмент")
    }
    const seen = new Set<string>()
    for (const tool of config.tools) validateCliTool(tool, seen)
    out.tools = config.tools
  } else if (transport === "plugin") {
    if (typeof config.pluginPath !== "string" || config.pluginPath.trim() === "") {
      throw new UserServerValidationError("Укажите путь к папке плагина в .mcp-hub/plugins/")
    }
    out.pluginPath = config.pluginPath.trim()
  }

  if (config.maxResultChars !== undefined) {
    out.maxResultChars =
      config.maxResultChars === null || config.maxResultChars <= 0 ? null : Math.floor(config.maxResultChars)
  }
  if (config.callTimeoutMs !== undefined && typeof config.callTimeoutMs === "number" && config.callTimeoutMs > 0) {
    out.callTimeoutMs = Math.floor(config.callTimeoutMs)
  }
  if (Array.isArray(config.secretEnvKeys)) {
    out.secretEnvKeys = config.secretEnvKeys.filter((k): k is string => typeof k === "string")
  }
  if (Array.isArray(config.secretHeaderKeys)) {
    out.secretHeaderKeys = config.secretHeaderKeys.filter((k): k is string => typeof k === "string")
  }
  return out
}

/** Создаёт пользовательский сервер. */
export function createUserServer(name: string, config: Partial<ServerConfig>, factoryNames: string[]): ServerConfig {
  const servers = readUserServers()
  const validated = validateUserServer(name, config, factoryNames, Object.keys(servers))
  const now = Date.now()
  const record: ServerConfig & { createdAt: number; updatedAt: number } = { ...validated, createdAt: now, updatedAt: now }
  servers[name] = record
  persist(servers)
  return record
}

/** Обновляет пользовательский сервер (полная замена конфига). */
export function updateUserServer(name: string, config: Partial<ServerConfig>, factoryNames: string[]): ServerConfig {
  const servers = readUserServers()
  if (!servers[name]) throw new UserServerValidationError(`Сервер "${name}" не найден среди пользовательских`)
  const validated = validateUserServer(name, config, factoryNames, Object.keys(servers), { allowExisting: true })
  const existing = servers[name] as ServerConfig & { createdAt?: number }
  const record: ServerConfig & { createdAt: number; updatedAt: number } = {
    ...validated,
    createdAt: existing.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  }
  servers[name] = record
  persist(servers)
  return record
}

/** Переименование = перенос записи под новым именем (вызывается из транзакции API, ТЗ п.4.3). */
export function renameUserServer(oldName: string, newName: string, factoryNames: string[]): void {
  const servers = readUserServers()
  const existing = servers[oldName]
  if (!existing) throw new UserServerValidationError(`Сервер "${oldName}" не найден среди пользовательских`)
  if (!isValidServerName(newName)) throw new UserServerValidationError(`Некорректное новое имя "${newName}"`)
  if (factoryNames.includes(newName) || servers[newName]) {
    throw new UserServerValidationError(`Имя "${newName}" уже занято`)
  }
  const renamed: ServerConfig & { updatedAt: number } = { ...existing, updatedAt: Date.now() }
  servers[newName] = renamed
  delete servers[oldName]
  persist(servers)
}

/** Удаляет пользовательский сервер. Возвращает true, если запись существовала. */
export function deleteUserServer(name: string): boolean {
  const servers = readUserServers()
  if (!servers[name]) return false
  delete servers[name]
  persist(servers)
  return true
}

/**
 * Подстановка ${env:ИМЯ} в строку. Отсутствующая переменная —
 * ошибка с внятным текстом (ТЗ п.4.5), а не пустая строка.
 */
function substituteEnvRefs(value: string): string {
  return value.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => {
    const resolved = process.env[key]
    if (resolved === undefined) {
      throw new Error(`Переменная окружения ${key} не задана`)
    }
    return resolved
  })
}

/** Подстановка ${env:X} во все значения записи (env или headers). */
export function substituteEnvRecord(record: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!record) return undefined
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, substituteEnvRefs(v)]))
}

/** Маскирует секретные значения для GET-выдачи (ТЗ п.4.7): ${env:X} остаётся видимым. */
export function maskSecrets(
  record: Record<string, string> | undefined,
  secretKeys: string[] | undefined,
): Record<string, string> | undefined {
  if (!record) return undefined
  const secrets = new Set(secretKeys ?? [])
  return Object.fromEntries(
    Object.entries(record).map(([k, v]) => [
      k,
      secrets.has(k) && !v.startsWith("${env:") ? "•••" : v,
    ]),
  )
}
