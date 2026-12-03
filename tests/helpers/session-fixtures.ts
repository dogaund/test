/**
 * ARCH5 §4.2: ОБЩИЙ стенд сессионных тестов вместо ~80 копий
 * mkCompletion / mkClient / mkLease / mkHost / okResult по тестовым файлам.
 *
 * Фабрики параметризованы ровно теми различиями, что были между копиями
 * (провайдер, реакция на abort, тайминги, форма журнала вызовов, запись
 * write_file на диск, счётчик освобождения снапшотов), — поведение каждой
 * заменённой копии сохранено байт-в-байт; файлы держат однострочные
 * обёртки со своими сигнатурами (`function mkClient(script: Scripted[]) {
 * return scriptedClient(script, {...}) }`), поэтому места вызова не менялись.
 *
 * Чистый модуль: без vitest-хуков и без runtime-импорта сессии.
 */
import fs from "node:fs"
import path from "node:path"
import type { ChatMessage, ToolCall, WorkerCompletion, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import type { AgentEvent, AgentSessionService, EndpointLease } from "@/lib/mcp-hub/agent/session"

/** Шаг сценария модели. `fail` — бросить ошибку вместо ответа. */
export interface ScriptStep {
  text?: string
  toolCalls?: ToolCall[]
  fail?: Error
}

export interface CompletionTiming { ttftMs: number; genMs: number }

const DEFAULT_TIMING: CompletionTiming = { ttftMs: 5, genMs: 10 }

/** Ответ модели по шагу сценария (usage 10/5, finish=stop). */
export function mkCompletion(step: ScriptStep, timing: CompletionTiming = DEFAULT_TIMING): WorkerCompletion {
  return {
    text: step.text ?? "",
    toolCalls: step.toolCalls ?? [],
    usage: { inputTokens: 10, outputTokens: 5 },
    finishReason: "stop",
    timing: { ...timing },
  }
}

/** Паспорт провайдера с тарифом: нужен тестам стоимости/взвешенного входа и подсказок «дольше обычного». */
export const PRICED_PROVIDER = {
  id: "prov", model: "m1", protocol: "openai", baseUrl: "https://api.example.com", freeTokens: false,
  pricing: { inputPer1M: 15, outputPer1M: 60 }, models: [{ id: "m1" }],
  capabilities: { vision: "none", toolCalling: "native", maxContextTokens: 100_000, maxOutputTokens: 4_000 },
}

export interface ScriptedClientOptions {
  /** Паспорт провайдера (по умолчанию пустой двойник `{}`). */
  provider?: unknown
  /** Прерванный запрос бросает «aborted» (после выбора шага и проверки `fail`). */
  abortAware?: boolean
  timing?: CompletionTiming
}

export type ScriptedClient = WorkerLLMClient & {
  /** Снимки сообщений каждого запроса. */
  calls: ChatMessage[][]
  /** Эфемерный <state> каждого запроса. */
  states: Array<string | undefined>
}

/**
 * Клиент модели по сценарию: шаг i (последний повторяется). Порядок как у
 * прежних копий: запись запроса → выбор шага → `fail` → abort → ответ.
 */
export function scriptedClient(script: readonly ScriptStep[], opts: ScriptedClientOptions = {}): ScriptedClient {
  let i = 0
  const calls: ChatMessage[][] = []
  const states: Array<string | undefined> = []
  return {
    calls,
    states,
    // Свежая копия на клиента: прежние копии создавали литерал провайдера на каждый вызов.
    provider: structuredClone(opts.provider ?? {}) /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete(request) {
      calls.push(request.messages.map(m => ({ ...m })))
      states.push(request.ephemeralState)
      const step = script[Math.min(i, script.length - 1)]!
      i++
      if (step.fail) throw step.fail
      if (opts.abortAware && request.signal?.aborted) throw new Error("aborted")
      return mkCompletion(step, opts.timing)
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
}

/** Аренда эндпоинта (окно 100k, вывод 4k, таймаут 60 с). */
export function mkLease(client: WorkerLLMClient, contextTokens = 100_000, providerId = "prov"): EndpointLease {
  return {
    client, providerId, model: "m1", keyId: "k1", contextTokens, maxOutputTokens: 4_000, requestTimeoutMs: 60_000,
    noteStart: () => {}, success: () => {}, failure: () => {},
  }
}

/** Успешный текстовый результат инструмента. */
export const okResult = (text = "содержимое файла"): HostToolResult => ({ content: [{ type: "text", text }], isError: false })

/** Результат инструмента: готовый или вычисляемый по аргументам вызова. */
export type ToolResponder = HostToolResult | ((args: Record<string, unknown>) => HostToolResult)

const NO_MOCK = (name: string): HostToolResult => ({ content: [{ type: "text", text: `нет мока: ${name}` }], isError: true })
const QUIET_LOGGER = { info: () => {}, warn: () => {}, error: () => {} }

export interface FakeHostOptions {
  /** Ответ на инструмент без мока (по умолчанию — ошибка «нет мока»). */
  fallback?: HostToolResult
  /** Успешный `*write_file` с путём внутри каталога проекта пишется на диск. */
  writeToProject?: boolean
  /** Хост реализует evictSnapshots (no-op). */
  evictSnapshots?: boolean
}

export type FakeHost = DelegateHost & { ran: string[]; ranArgs: Record<string, unknown>[] }

/** Хост инструментов по таблице ответов; журнал — имена (`ran`) и аргументы (`ranArgs`). */
export function fakeHost(results: Record<string, ToolResponder> = {}, opts: FakeHostOptions = {}): FakeHost {
  const ran: string[] = []
  const ranArgs: Record<string, unknown>[] = []
  return {
    ran,
    ranArgs,
    async runTool(name, args, _signal, context) {
      ran.push(name)
      ranArgs.push((args ?? {}) as Record<string, unknown>)
      const responder = results[name]
      if (!responder) return opts.fallback ?? NO_MOCK(name)
      const result = typeof responder === "function" ? responder((args ?? {}) as Record<string, unknown>) : responder
      if (opts.writeToProject && !result.isError && /(?:^|__)write_file$/.test(name) && typeof args?.path === "string" && typeof args?.content === "string" && context?.projectDir) {
        const target = path.resolve(context.projectDir, args.path)
        if (target.startsWith(path.resolve(context.projectDir) + path.sep)) {
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, args.content)
        }
      }
      return result
    },
    resolveToolDefs: () => [],
    isScreenshotTool: () => false,
    storeArtifact: () => "art_1",
    readArtifact: () => null,
    ...(opts.evictSnapshots ? { evictSnapshots: () => {} } : {}),
    logger: QUIET_LOGGER,
  }
}

export interface RecordedCall {
  name: string
  args: Record<string, unknown>
  context?: { caller?: string; chatId?: string; projectDir?: string }
}

export interface RecordingHostOptions {
  fallback?: HostToolResult
  /** Записывать контекст вызова (caller/chatId/projectDir). */
  withContext?: boolean
  /** evictSnapshots считает освобождения в `evicted`. */
  countEvictions?: boolean
}

export type RecordingHost = DelegateHost & { ran: RecordedCall[]; evicted: number }

/** Хост инструментов с журналом вызовов-объектов (`ran: {name, args[, context]}[]`). */
export function recordingHost(results: Record<string, ToolResponder> = {}, opts: RecordingHostOptions = {}): RecordingHost {
  const ran: RecordedCall[] = []
  const host: RecordingHost = {
    ran,
    evicted: 0,
    async runTool(name, args, _signal, context) {
      const callArgs = (args ?? {}) as Record<string, unknown>
      ran.push(opts.withContext ? { name, args: callArgs, context } : { name, args: callArgs })
      const responder = results[name]
      if (!responder) return opts.fallback ?? NO_MOCK(name)
      return typeof responder === "function" ? responder(callArgs) : responder
    },
    resolveToolDefs: () => [],
    isScreenshotTool: () => false,
    storeArtifact: () => "art_1",
    readArtifact: () => null,
    ...(opts.countEvictions ? { evictSnapshots: () => { host.evicted++ } } : {}),
    logger: QUIET_LOGGER,
  }
  return host
}

/**
 * События хода до `done` включительно — по подписке, без поллинга. Только
 * type-импорт сессии: подходит и файлам с динамическим импортом сессии.
 */
export function collectEvents(svc: Pick<AgentSessionService, "subscribe">, chatId: string, timeoutMs = 10_000): Promise<AgentEvent[]> {
  return new Promise((resolve, reject) => {
    const events: AgentEvent[] = []
    let settled = false
    // Отписка откладывается на микрозадачу: subscribe может синхронно
    // проиграть историю (включая done) ДО того, как вернёт функцию отписки.
    // Имя читается внутри микрозадачи — к этому моменту const уже инициализирован.
    const release = () => { void Promise.resolve().then(() => unsubscribe?.()) }
    const timer = setTimeout(() => {
      settled = true
      release()
      reject(new Error(`ход не завершился за ${timeoutMs} мс: ${JSON.stringify(events.map(e => e.type))}`))
    }, timeoutMs)
    const unsubscribe = svc.subscribe(chatId, ev => {
      if (settled) return
      events.push(ev)
      if (ev.type === "done") { settled = true; clearTimeout(timer); release(); resolve(events) }
    })
    if (!unsubscribe) { settled = true; clearTimeout(timer); reject(new Error("подписка не удалась: ход не идёт")) }
  })
}
