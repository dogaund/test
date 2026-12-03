"use client"

import { useState } from "react"
import { Check, Download, FlaskConical, Loader2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import type { HubSnapshot, ServerConfig, TransportKind } from "@/lib/mcp-hub/types"

/** Отчёт теста подключения (ТЗ п.2.2): 4 стадии + список инструментов с токенами. */
interface TestStageView {
  id: string
  title: string
  ok: boolean
  detail?: string
  error?: string
}

interface TestResultView {
  ok: boolean
  stages: TestStageView[]
  tools?: Array<{ name: string; description?: string; tokens: number }>
  totalTokens?: number
}

interface ServerFormProps {
  /** null = создание нового; иначе редактирование существующего пользовательского. */
  initialName: string | null
  initialConfig: ServerConfig | null
  onClose: () => void
  onSaved: (snapshot: HubSnapshot) => Promise<void>
}

/** Record<string,string> → строки "KEY=value" для textarea. */
function recordToLines(record: Record<string, string> | undefined): string {
  if (!record) return ""
  return Object.entries(record)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n")
}

/** Строки "KEY=value" → Record. Пустые строки и строки без «=» игнорируются. */
function linesToRecord(text: string): Record<string, string> | undefined {
  const record: Record<string, string> = {}
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed === "") continue
    const eq = trimmed.indexOf("=")
    if (eq <= 0) continue
    record[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  return Object.keys(record).length > 0 ? record : undefined
}

const TRANSPORT_OPTIONS: Array<{ id: TransportKind; label: string; hint: string }> = [
  { id: "stdio", label: "stdio", hint: "Локальный процесс (npx/node/python)" },
  { id: "http", label: "http", hint: "Удалённый MCP по Streamable HTTP" },
  { id: "sse", label: "sse", hint: "Удалённый MCP по SSE (legacy)" },
  { id: "cli", label: "cli", hint: "Обёртки над командами без MCP-сервера" },
  { id: "plugin", label: "plugin", hint: "JS-модуль в процессе хаба" },
]

const CLI_TOOLS_PLACEHOLDER = `[
  {
    "name": "git_status",
    "description": "Статус git-репозитория",
    "command": "git",
    "args": ["status", "--short"],
    "cwd": "{projectDir}",
    "timeoutMs": 10000
  },
  {
    "name": "git_log",
    "description": "Последние коммиты",
    "command": "git",
    "args": ["log", "--oneline", "-n", "{count}"],
    "params": {
      "count": { "type": "number", "default": 10, "min": 1, "max": 100 }
    },
    "cwd": "{projectDir}"
  }
]`

/**
 * Форма создания/редактирования пользовательского источника (ТЗ этапы 2/4/6/7):
 * все 5 типов транспорта, тест подключения с пошаговым отчётом ДО сохранения,
 * секреты вводятся как значения env/headers и маскируются при показе.
 */
export function ServerForm({ initialName, initialConfig, onClose, onSaved }: ServerFormProps) {
  const isEdit = initialName !== null
  const [name, setName] = useState(initialName ?? "")
  const [transport, setTransport] = useState<TransportKind>(initialConfig?.transport ?? "stdio")
  const [command, setCommand] = useState(initialConfig?.command ?? "")
  const [argsText, setArgsText] = useState((initialConfig?.args ?? []).join("\n"))
  const [envText, setEnvText] = useState(recordToLines(initialConfig?.env))
  const [secretEnvKeys, setSecretEnvKeys] = useState((initialConfig?.secretEnvKeys ?? []).join(", "))
  const [cwd, setCwd] = useState(initialConfig?.cwd ?? "")
  const [url, setUrl] = useState(initialConfig?.url ?? "")
  const [headersText, setHeadersText] = useState(recordToLines(initialConfig?.headers))
  const [secretHeaderKeys, setSecretHeaderKeys] = useState((initialConfig?.secretHeaderKeys ?? []).join(", "))
  const [toolsJson, setToolsJson] = useState(
    initialConfig?.tools ? JSON.stringify(initialConfig.tools, null, 2) : "",
  )
  const [pluginPath, setPluginPath] = useState(initialConfig?.pluginPath ?? "")
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<TestResultView | null>(null)

  /** Собирает ServerConfig из полей формы; бросает Error при кривом JSON cli-инструментов. */
  const buildConfig = (): ServerConfig => {
    const config: ServerConfig = { command: "", enabled: initialConfig?.enabled ?? true, transport }
    if (transport === "stdio") {
      config.command = command.trim()
      const args = argsText
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "")
      if (args.length > 0) config.args = args
      config.env = linesToRecord(envText)
      const secrets = secretEnvKeys
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "")
      if (secrets.length > 0) config.secretEnvKeys = secrets
      if (cwd.trim() !== "") config.cwd = cwd.trim()
    } else if (transport === "http" || transport === "sse") {
      config.url = url.trim()
      config.headers = linesToRecord(headersText)
      const secrets = secretHeaderKeys
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "")
      if (secrets.length > 0) config.secretHeaderKeys = secrets
    } else if (transport === "cli") {
      let parsed: unknown
      try {
        parsed = JSON.parse(toolsJson)
      } catch {
        throw new Error("Инструменты cli: некорректный JSON")
      }
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error("Инструменты cli: нужен непустой массив инструментов")
      }
      config.tools = parsed as ServerConfig["tools"]
    } else if (transport === "plugin") {
      config.pluginPath = pluginPath.trim()
    }
    return config
  }

  /** Тест подключения БЕЗ сохранения (ТЗ п.2.2): POST /api/user-servers/test. */
  const handleTest = async () => {
    setError(null)
    setTestResult(null)
    let config: ServerConfig
    try {
      config = buildConfig()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return
    }
    setTesting(true)
    try {
      const res = await fetch("/api/user-servers/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), config }),
      })
      const body = await res.json()
      if (!res.ok) {
        setError(body?.error ?? `Ошибка API: ${res.status}`)
        return
      }
      setTestResult(body as TestResultView)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    setError(null)
    let config: ServerConfig
    try {
      config = buildConfig()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return
    }
    setSaving(true)
    try {
      const endpoint = isEdit
        ? `/api/user-servers/${encodeURIComponent(initialName)}`
        : "/api/user-servers"
      const res = await fetch(endpoint, {
        method: isEdit ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          isEdit ? { config, newName: name.trim() !== initialName ? name.trim() : undefined } : { name: name.trim(), config },
        ),
      })
      const body = await res.json()
      if (!res.ok) {
        setError(body?.error ?? `Ошибка API: ${res.status}`)
        return
      }
      await onSaved(body as HubSnapshot)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const inputClass =
    "h-7 w-full rounded border border-input bg-transparent px-2 font-mono text-[11px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
  const labelClass = "text-[11px] text-muted-foreground font-medium"

  return (
    <Card className="border-primary/40">
      <CardHeader className="pb-2 flex flex-row items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">
          {isEdit ? `Редактирование источника «${initialName}»` : "Новый источник инструментов"}
        </h3>
        <Button variant="ghost" size="sm" className="h-6 w-6 p-0" onClick={onClose} aria-label="Закрыть форму">
          <X className="size-3.5" />
        </Button>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <label htmlFor="sf-name" className={labelClass}>
              Имя (латиница/цифры/дефис)
            </label>
            <input
              id="sf-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="my-server"
              className={inputClass}
              spellCheck={false}
            />
          </div>
          <div className="flex flex-col gap-1">
            <span className={labelClass}>Тип источника</span>
            <div className="flex flex-wrap gap-1">
              {TRANSPORT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setTransport(opt.id)
                    setTestResult(null)
                  }}
                  title={opt.hint}
                  className={cn(
                    "rounded border px-2 py-0.5 font-mono text-[11px] transition-colors",
                    transport === opt.id
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-input text-muted-foreground hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {transport === "stdio" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor="sf-command" className={labelClass}>
                Команда
              </label>
              <input
                id="sf-command"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder="npx"
                className={inputClass}
                spellCheck={false}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="sf-cwd" className={labelClass}>
                Рабочая директория (пусто = директория хаба)
              </label>
              <input
                id="sf-cwd"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/path/to/project"
                className={inputClass}
                spellCheck={false}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="sf-args" className={labelClass}>
                Аргументы (по одному в строке)
              </label>
              <Textarea
                id="sf-args"
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/tmp"}
                className="font-mono text-[11px] min-h-20"
                spellCheck={false}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="sf-env" className={labelClass}>
                Переменные окружения (KEY=value; поддерживается {"${env:ИМЯ}"})
              </label>
              <Textarea
                id="sf-env"
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
                placeholder={"API_KEY=${env:MY_API_KEY}\nDEBUG=1"}
                className="font-mono text-[11px] min-h-20"
                spellCheck={false}
              />
              <label htmlFor="sf-secret-env" className={labelClass}>
                Секретные ключи env (через запятую — значения будут маскироваться)
              </label>
              <input
                id="sf-secret-env"
                value={secretEnvKeys}
                onChange={(e) => setSecretEnvKeys(e.target.value)}
                placeholder="API_KEY, TOKEN"
                className={inputClass}
                spellCheck={false}
              />
            </div>
          </div>
        )}

        {(transport === "http" || transport === "sse") && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1 sm:col-span-2">
              <label htmlFor="sf-url" className={labelClass}>
                URL удалённого MCP
              </label>
              <input
                id="sf-url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://mcp.example.com/mcp"
                className={inputClass}
                spellCheck={false}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="sf-headers" className={labelClass}>
                Заголовки (KEY=value; поддерживается {"${env:ИМЯ}"})
              </label>
              <Textarea
                id="sf-headers"
                value={headersText}
                onChange={(e) => setHeadersText(e.target.value)}
                placeholder={"Authorization=Bearer ${env:MCP_TOKEN}"}
                className="font-mono text-[11px] min-h-20"
                spellCheck={false}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="sf-secret-headers" className={labelClass}>
                Секретные заголовки (через запятую)
              </label>
              <input
                id="sf-secret-headers"
                value={secretHeaderKeys}
                onChange={(e) => setSecretHeaderKeys(e.target.value)}
                placeholder="Authorization"
                className={inputClass}
                spellCheck={false}
              />
              <p className="text-[10px] text-muted-foreground leading-snug">
                У удалённых источников память не замеряется — в карточке будет лейбл «remote».
              </p>
            </div>
          </div>
        )}

        {transport === "cli" && (
          <div className="flex flex-col gap-1">
            <label htmlFor="sf-tools" className={labelClass}>
              Инструменты (JSON-массив; {"{плейсхолдеры}"} в args станут параметрами модели)
            </label>
            <Textarea
              id="sf-tools"
              value={toolsJson}
              onChange={(e) => setToolsJson(e.target.value)}
              placeholder={CLI_TOOLS_PLACEHOLDER}
              className="font-mono text-[11px] min-h-48"
              spellCheck={false}
            />
            <p className="text-[10px] text-muted-foreground leading-snug">
              Команды запускаются напрямую без shell; параметры валидируются по схеме до запуска. Таймаут по
              умолчанию 10 с, вывод обрезается до 20 000 символов. Поддерживаются {"{projectDir}"} и {"{hubDir}"} в
              cwd/args.
            </p>
          </div>
        )}

        {transport === "plugin" && (
          <div className="flex flex-col gap-1">
            <label htmlFor="sf-plugin" className={labelClass}>
              Папка плагина (внутри .mcp-hub/plugins/)
            </label>
            <input
              id="sf-plugin"
              value={pluginPath}
              onChange={(e) => setPluginPath(e.target.value)}
              placeholder="my-plugin"
              className={inputClass}
              spellCheck={false}
            />
            <div className="flex items-center gap-2 mt-1">
              {/* Кнопка Button в этом проекте не поддерживает asChild — стилизуем ссылку напрямую. */}
              <a
                href="/api/user-servers/plugin-template"
                download="index.mjs"
                className="inline-flex h-6 items-center gap-1 rounded-md border border-input bg-transparent px-2 text-[11px] font-medium transition-colors hover:bg-accent hover:text-accent-foreground"
              >
                <Download className="size-3" aria-hidden="true" />
                Скачать шаблон index.mjs
              </a>
              <p className="text-[10px] text-muted-foreground leading-snug">
                Положите index.mjs в .mcp-hub/plugins/&lt;папка&gt;/ — правка кода + «Переподключить» подхватит
                изменения без рестарта хаба.
              </p>
            </div>
          </div>
        )}

        {error && (
          <p role="alert" className="text-[11px] text-destructive leading-snug">
            {error}
          </p>
        )}

        {/* Пошаговый отчёт теста (ТЗ п.2.2): spawn → handshake → tools → tokens */}
        {testResult && (
          <div className="flex flex-col gap-1 rounded border border-border bg-muted/30 p-2">
            {testResult.stages.map((stage) => (
              <div key={stage.id} className="flex items-start gap-1.5">
                {stage.ok ? (
                  <Check className="size-3.5 shrink-0 text-success mt-px" aria-hidden="true" />
                ) : (
                  <X className="size-3.5 shrink-0 text-destructive mt-px" aria-hidden="true" />
                )}
                <div className="min-w-0">
                  <span className="text-[11px] font-medium">{stage.title}</span>
                  {stage.detail && <span className="text-[11px] text-muted-foreground"> — {stage.detail}</span>}
                  {stage.error && <p className="text-[11px] text-destructive break-words">{stage.error}</p>}
                </div>
              </div>
            ))}
            {testResult.ok && testResult.tools && testResult.tools.length > 0 && (
              <div className="mt-1 border-t border-border pt-1">
                <p className="text-[11px] text-muted-foreground mb-1">
                  Инструментов: {testResult.tools.length} · ≈{(testResult.totalTokens ?? 0).toLocaleString("ru-RU")}{" "}
                  ток. в контексте
                </p>
                <ul className="flex flex-col gap-0.5 max-h-40 overflow-y-auto">
                  {testResult.tools.map((t) => (
                    <li key={t.name} className="flex items-baseline gap-1.5 text-[11px]">
                      <span className="font-mono shrink-0">{t.name}</span>
                      <span className="text-muted-foreground truncate">{t.description ?? ""}</span>
                      <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">~{t.tokens}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-[11px] bg-transparent"
            disabled={testing || saving || name.trim() === ""}
            onClick={() => void handleTest()}
          >
            {testing ? <Loader2 className="size-3 animate-spin" /> : <FlaskConical className="size-3" />}
            Тест подключения
          </Button>
          <Button
            size="sm"
            className="h-7 px-2.5 text-[11px]"
            disabled={saving || testing || name.trim() === ""}
            onClick={() => void handleSave()}
          >
            {saving ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
            {isEdit ? "Сохранить изменения" : "Создать источник"}
          </Button>
          <p className="text-[10px] text-muted-foreground ml-auto">
            Хранится в .mcp-hub/user-servers.json — заводской mcp-servers.json не трогается
          </p>
        </div>
      </CardContent>
    </Card>
  )
}
