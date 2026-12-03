/**
 * Fake LLM-сервер для тестов (§H.2): локальный http.createServer с
 * программируемым сценарием ответов. Поддерживает оба протокола:
 *  - openai chat completions (POST /chat/completions, GET /models)
 *  - anthropic messages     (POST /v1/messages, GET /v1/models)
 *
 * Сценарий — очередь ScriptedResponse: каждый входящий completion-запрос
 * снимает голову очереди. Последний элемент «залипает» (повторяется), чтобы
 * probe/повторы после конца сценария не роняли тест.
 */

import http from "node:http"
import { once } from "node:events"

export interface ScriptedToolCall {
  name: string
  args: Record<string, unknown>
}

export type ScriptedResponse =
  | { kind: "text"; text: string; inputTokens?: number; outputTokens?: number }
  /**
   * Д36: ответ reasoning-модели (Groq `openai/gpt-oss-*`, DeepSeek R1): рассуждение
   * приходит в поле `reasoning`, а `content` остаётся ПУСТЫМ при finish_reason
   * `stop`. Воспроизводит наблюдавшийся на живом Groq случай, когда хаб читал
   * только `content`, видел "" и слал холостые ре-промпты.
   */
  | {
      kind: "reasoning_only"
      reasoning: string
      /**
       * Имя поля разнится: Groq — `reasoning`, NVIDIA NIM — `reasoning_content`.
       * Д42: `thinking` — блок Messages API (протокол anthropic).
       */
      field?: "reasoning" | "reasoning_content" | "thinking"
      inputTokens?: number
      outputTokens?: number
    }
  | { kind: "tool_calls"; calls: ScriptedToolCall[]; text?: string; inputTokens?: number; outputTokens?: number }
  | { kind: "error"; status: number; retryAfterSec?: number; body?: string }
  | { kind: "hang"; ms?: number }

export interface RecordedRequest {
  path: string
  body: Record<string, unknown>
  at: number
  /** true — клиент разорвал соединение до ответа (abort). */
  aborted: boolean
}

export class FakeLLMServer {
  private server: http.Server
  private script: ScriptedResponse[] = []
  /** Все completion-запросы (для ассертов: количество, тела, разрывы). */
  readonly requests: RecordedRequest[] = []
  port = 0
  /** SSE-режим (§1): completion отдаётся как text/event-stream с задержками. */
  private streaming = false
  private ttftDelayMs = 20
  private tokenDelayMs = 6
  /** Д27: `usage.completion_time` (сек) — замер генерации на стороне провайдера. */
  private completionTimeSec: number | null = null

  constructor(private protocol: "openai" | "anthropic" = "openai") {
    this.server = http.createServer((req, res) => void this.handle(req, res))
  }

  /** Включает SSE-стриминг ответов (для проверки TTFT/TPS). */
  enableStreaming(ttftDelayMs = 20, tokenDelayMs = 6): void {
    this.streaming = true
    this.ttftDelayMs = ttftDelayMs
    this.tokenDelayMs = tokenDelayMs
  }

  /**
   * Д27: заставляет сервер сообщать время генерации, как это делает Groq
   * (`usage.completion_time` в секундах). Позволяет смоделировать расхождение
   * между реальной генерацией и промежутком прихода слипшихся чанков.
   */
  reportCompletionTime(sec: number | null): void {
    this.completionTimeSec = sec
  }

  /** Добавляет ответы в конец сценария. */
  enqueue(...responses: ScriptedResponse[]): void {
    this.script.push(...responses)
  }

  /** Сколько completion-запросов пришло. */
  get completionCount(): number {
    return this.requests.length
  }

  /**
   * Пик одновременно обрабатываемых completion-запросов. Прямая мера
   * параллельности: тайминги на быстрых ответах сливаются в один интервал и
   * не отличают «одновременно» от «подряд», а этот счётчик отличает.
   */
  get peakConcurrent(): number {
    return this.peak
  }
  private peak = 0
  private live = 0

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`
  }

  /** Запуск на случайном порту, либо на конкретном (для «оживления» на том же порту). */
  async start(port = 0): Promise<void> {
    this.server.listen(port, "127.0.0.1")
    await once(this.server, "listening")
    const addr = this.server.address()
    if (addr && typeof addr === "object") this.port = addr.port
  }

  async stop(): Promise<void> {
    // Форсируем разрыв висящих соединений (сценарий "hang"), иначе close() ждёт вечно.
    this.server.closeAllConnections?.()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  private next(): ScriptedResponse {
    if (this.script.length === 0) return { kind: "text", text: '{"summary":"ok","steps":[]}' }
    // Последний элемент залипает: probe и лишние повторы не ломают сценарий.
    return this.script.length === 1 ? this.script[0] : (this.script.shift() as ScriptedResponse)
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? "/"
    // Discovery-эндпоинты.
    if (req.method === "GET" && (url === "/models" || url === "/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "fake-model", context_length: 8192 }] }))
      return
    }
    if (req.method !== "POST") {
      res.writeHead(404).end()
      return
    }

    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    let body: Record<string, unknown> = {}
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
    } catch {
      // пустое/битое тело — не важно для сценария
    }
    const record: RecordedRequest = { path: url, body, at: Date.now(), aborted: false }
    this.requests.push(record)
    // Замер параллельности: запрос «жив» с момента получения тела и до закрытия
    // ответа, поэтому одновременность видна даже на мгновенных ответах.
    this.live++
    if (this.live > this.peak) this.peak = this.live
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.live--
    }
    res.on("close", release)
    res.on("finish", release)
    req.on("aborted", () => (record.aborted = true))
    res.on("close", () => {
      if (!res.writableEnded) record.aborted = true
    })

    const scripted = this.next()
    if (scripted.kind === "hang") {
      // Висим до разрыва клиентом (или до ms), не отвечая.
      const ms = scripted.ms ?? 120_000
      const timer = setTimeout(() => {
        if (!res.writableEnded) res.writeHead(200, { "content-type": "application/json" }).end("{}")
      }, ms)
      timer.unref?.()
      return
    }
    if (scripted.kind === "error") {
      const headers: Record<string, string> = { "content-type": "application/json" }
      if (scripted.retryAfterSec !== undefined) headers["retry-after"] = String(scripted.retryAfterSec)
      res.writeHead(scripted.status, headers)
      res.end(scripted.body ?? JSON.stringify({ error: { message: `fake error ${scripted.status}` } }))
      return
    }

    const inputTokens = scripted.inputTokens ?? 10
    const outputTokens = scripted.outputTokens ?? 5
    if (this.streaming) {
      await this.streamResponse(res, scripted, inputTokens, outputTokens)
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    if (this.protocol === "anthropic") {
      const content: unknown[] = []
      if (scripted.kind === "reasoning_only") {
        // Д42: при field="thinking" отдаём НАСТОЯЩИЙ блок рассуждения Messages API
        // и НИ ОДНОГО текстового блока — так отвечает модель, которая уложилась в
        // рассуждение целиком. Иначе (совместимость с Д36) — рассуждение текстом.
        if (scripted.field === "thinking") content.push({ type: "thinking", thinking: scripted.reasoning })
        else content.push({ type: "text", text: scripted.reasoning })
      } else if (scripted.kind === "text") {
        content.push({ type: "text", text: scripted.text })
      } else {
        if (scripted.text) content.push({ type: "text", text: scripted.text })
        for (const [i, c] of scripted.calls.entries()) {
          content.push({ type: "tool_use", id: `tu_${this.requests.length}_${i}`, name: c.name, input: c.args })
        }
      }
      res.end(
        JSON.stringify({
          content,
          stop_reason: scripted.kind === "tool_calls" ? "tool_use" : "end_turn",
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        }),
      )
      return
    }
    // openai
    if (scripted.kind === "reasoning_only") {
      // Д36: именно так отвечает Groq gpt-oss-120b — content пуст, ответ в reasoning.
      res.end(
        JSON.stringify({
            choices: [
            {
              message: { role: "assistant", content: "", [scripted.field ?? "reasoning"]: scripted.reasoning },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens },
        }),
      )
      return
    }
    const message: Record<string, unknown> = { role: "assistant", content: scripted.kind === "text" ? scripted.text : (scripted.text ?? null) }
    if (scripted.kind === "tool_calls") {
      message.tool_calls = scripted.calls.map((c, i) => ({
        id: `call_${this.requests.length}_${i}`,
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.args) },
      }))
    }
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: scripted.kind === "tool_calls" ? "tool_calls" : "stop" }],
        usage: {
          prompt_tokens: inputTokens,
          completion_tokens: outputTokens,
          ...(this.completionTimeSec !== null ? { completion_time: this.completionTimeSec } : {}),
        },
      }),
    )
  }

  /** Отдаёт ответ как SSE-стрим с TTFT-задержкой и меж-токенными паузами (§1). */
  private async streamResponse(
    res: http.ServerResponse,
    scripted: ScriptedResponse & { kind: "text" | "tool_calls" | "reasoning_only" },
    inputTokens: number,
    outputTokens: number,
  ): Promise<void> {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
    const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    const text = scripted.kind === "reasoning_only" ? "" : (scripted.text ?? "")
    const pieces = text.length > 0 ? text.match(/.{1,8}/g) ?? [text] : []
    await sleep(this.ttftDelayMs)

    if (this.protocol === "anthropic") {
      send({ type: "message_start", message: { usage: { input_tokens: inputTokens, output_tokens: 0 } } })
      send({ type: "content_block_start", index: 0, content_block: { type: "text" } })
      for (const p of pieces) {
        send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: p } })
        await sleep(this.tokenDelayMs)
      }
      send({ type: "content_block_stop", index: 0 })
      if (scripted.kind === "tool_calls") {
        for (const [i, c] of scripted.calls.entries()) {
          const idx = i + 1
          send({ type: "content_block_start", index: idx, content_block: { type: "tool_use", id: `tu_${idx}`, name: c.name } })
          send({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: JSON.stringify(c.args) } })
          send({ type: "content_block_stop", index: idx })
          await sleep(this.tokenDelayMs)
        }
      }
      send({
        type: "message_delta",
        delta: { stop_reason: scripted.kind === "tool_calls" ? "tool_use" : "end_turn" },
        usage: { output_tokens: outputTokens },
      })
      send({ type: "message_stop" })
      res.end()
      return
    }

    // openai
    if (scripted.kind === "reasoning_only") {
      // Д36: дельты идут в `reasoning`, `content` не приходит ни разу.
      for (const p of scripted.reasoning.match(/.{1,8}/g) ?? []) {
        send({ choices: [{ index: 0, delta: { [scripted.field ?? "reasoning"]: p }, finish_reason: null }] })
        await sleep(this.tokenDelayMs)
      }
      send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })
      send({ usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens } })
      res.write("data: [DONE]\n\n")
      res.end()
      return
    }
    for (const p of pieces) {
      send({ choices: [{ index: 0, delta: { content: p }, finish_reason: null }] })
      await sleep(this.tokenDelayMs)
    }
    if (scripted.kind === "tool_calls") {
      for (const [i, c] of scripted.calls.entries()) {
        send({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: i, id: `call_${i}`, function: { name: c.name, arguments: JSON.stringify(c.args) } }] },
              finish_reason: null,
            },
          ],
        })
        await sleep(this.tokenDelayMs)
      }
    }
    send({ choices: [{ index: 0, delta: {}, finish_reason: scripted.kind === "tool_calls" ? "tool_calls" : "stop" }] })
    send({
      choices: [],
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        ...(this.completionTimeSec !== null ? { completion_time: this.completionTimeSec } : {}),
      },
    })
    res.write("data: [DONE]\n\n")
    res.end()
  }
}

/** Утилита финального JSON-отчёта воркера в одну строку. */
export function finalReport(summary: string, steps: Array<{ id: string; status?: string; note?: string }> = []): string {
  return JSON.stringify({
    summary,
    steps: steps.map((s) => ({ id: s.id, status: s.status ?? "done", note: s.note ?? "" })),
  })
}
