import type { ChatMessage, ToolDef } from "../../protocol"
import { RequestAdmissionError, type AttemptInfo } from "../../delegate/request-admission"

/**
 * ТЗ V39-09: финальный `PreparedRequest` — неизменяемый снимок того, что
 * разрешено отправить: сообщения, схемы, модель, выходной cap и ревизия
 * review. Каждая фактическая сетевая попытка (первая и повторы адаптера)
 * проверяется `admitNetworkAttempt` по СЕРИАЛИЗОВАННОМУ телу:
 *
 *  1. размер тела в байтах ≤ лимита провайдера;
 *  2. пары tool-call/result целы (каждый результат — на предшествующий вызов,
 *     у каждого вызова есть результат) во всех трёх диалектах (Chat
 *     Completions, Anthropic Messages, Responses);
 *  3. модель, выходной cap, набор функций-инструментов и число изображений не
 *     вышли за снимок (адаптер не может добавить схему/картинку после review);
 *  4. оценка входа попытки помещается в окно модели;
 *  5. резерв попытки проходит жёсткий бюджет хода (через коллбэк `reserve`);
 *  6. если состав прошёл review пользователя — повтор адаптера не меняет
 *     «скелет» протокола (роли, id вызовов, тексты user/tool, изображения):
 *     такие изменения требуют нового согласования и не подменяются молча.
 *
 * Модуль чистый (без ФС/сети): тестируется на телах мок-транспорта.
 */

export interface PreparedRequest {
  readonly revision: string | null
  /** Состав прошёл review пользователя (редактор запроса). */
  readonly reviewed: boolean
  readonly model: string | null
  readonly maxOutputTokens: number | null
  readonly toolNames: ReadonlySet<string>
  readonly imageCount: number
  readonly messageCount: number
  /** Оценка входных токенов подготовленного тела (та же, что у admission хода). */
  readonly inputEstimate: number | null
  /** Предел входа окна (snapshot.inputLimit); null — не проверять. */
  readonly inputLimit: number | null
  readonly maxRequestBytes: number
}

export function freezePreparedRequest(input: {
  messages: readonly ChatMessage[]
  tools: readonly ToolDef[]
  model?: string | null
  maxOutputTokens?: number | null
  revision?: string | null
  reviewed?: boolean
  inputEstimate?: number | null
  inputLimit?: number | null
  maxRequestBytes?: number
}): PreparedRequest {
  const imageCount = input.messages.reduce((n, m) => n + (m.images?.length ?? 0), 0)
  return Object.freeze({
    revision: input.revision ?? null,
    reviewed: input.reviewed === true,
    model: input.model ?? null,
    maxOutputTokens: typeof input.maxOutputTokens === "number" && Number.isFinite(input.maxOutputTokens) ? input.maxOutputTokens : null,
    toolNames: new Set(input.tools.map(t => t.name)),
    imageCount,
    messageCount: input.messages.length,
    inputEstimate: typeof input.inputEstimate === "number" ? input.inputEstimate : null,
    inputLimit: typeof input.inputLimit === "number" && Number.isFinite(input.inputLimit) && input.inputLimit > 0 ? input.inputLimit : null,
    maxRequestBytes: input.maxRequestBytes && input.maxRequestBytes > 0 ? input.maxRequestBytes : 16 * 1024 ** 2,
  })
}

/* ------------------------------------------------------------------------- */
/* Разбор сериализованного тела провайдера                                     */
/* ------------------------------------------------------------------------- */

export interface BodyShape {
  bytes: number
  model: string | null
  maxOutput: number | null
  functionTools: string[]
  imageCount: number
  calls: string[]
  results: string[]
  orphanResults: string[]
  unansweredCalls: string[]
  /** Отпечаток протокольного скелета (без reasoning/thinking/compaction). */
  skeleton: string
}

const IMAGE_TYPES = new Set(["image", "input_image", "image_url"])
/** Плейсхолдеры, которые адаптер вставляет вместо удалённого мышления. */
const ADAPTER_PLACEHOLDER_RE = /^\((?:прошлое мышление опущено[^)]*|пусто|пустой ответ)\)$/

function shortHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h.toString(16).padStart(8, "0")
}

function countImages(node: unknown, depth = 0): number {
  if (depth > 12 || node === null || typeof node !== "object") return 0
  if (Array.isArray(node)) return node.reduce((n: number, v) => n + countImages(v, depth + 1), 0)
  const rec = node as Record<string, unknown>
  let n = typeof rec.type === "string" && IMAGE_TYPES.has(rec.type) ? 1 : 0
  for (const [key, value] of Object.entries(rec)) {
    if (key === "image_url" && n) continue
    if (typeof value === "object") n += countImages(value, depth + 1)
  }
  return n
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map(block => {
    const b = block as Record<string, unknown>
    if (typeof b?.text === "string" && (b.type === "text" || b.type === "input_text" || b.type === "output_text" || b.type === undefined)) return b.text
    if (b?.type === "tool_result") return textOf(b.content)
    return ""
  }).join("\n")
}

function functionToolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return []
  const out: string[] = []
  for (const raw of tools) {
    const t = raw as Record<string, unknown>
    if (!t || typeof t !== "object") continue
    const fn = t.function as Record<string, unknown> | undefined
    if (fn && typeof fn.name === "string") { out.push(fn.name); continue }
    // Anthropic custom tool: name + input_schema; Responses function tool: type=function.
    if (typeof t.name === "string" && (t.input_schema !== undefined || t.type === "function" || t.type === "custom" || t.type === undefined)) out.push(t.name)
    // Серверные инструменты (type=tool_search…, web_search…) — не функции модели.
  }
  return out
}

export function inspectProviderBody(body: Record<string, unknown>): BodyShape {
  let bytes = 0
  try { bytes = Buffer.byteLength(JSON.stringify(body)) } catch { bytes = Number.POSITIVE_INFINITY }
  const calls: string[] = []
  const results: string[] = []
  const orphanResults: string[] = []
  const seenCalls = new Set<string>()
  const answered = new Set<string>()
  const skeleton: string[] = []
  const noteCall = (id: unknown) => { if (typeof id === "string" && id) { calls.push(id); seenCalls.add(id) } }
  const noteResult = (id: unknown) => {
    if (typeof id !== "string" || !id) { orphanResults.push("(без id)"); return }
    results.push(id)
    if (!seenCalls.has(id)) orphanResults.push(id)
    else answered.add(id)
  }
  const skel = (role: string, text: string, ids: string[]) => {
    const clean = ADAPTER_PLACEHOLDER_RE.test(text.trim()) ? "" : text
    skeleton.push(`${role}:${ids.join(",")}:${shortHash(clean)}`)
  }

  if (Array.isArray(body.messages)) {
    for (const raw of body.messages) {
      const m = raw as Record<string, unknown>
      const role = String(m?.role ?? "?")
      const ids: string[] = []
      // Chat Completions: assistant.tool_calls[] / role=tool + tool_call_id.
      if (Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) { const id = (tc as { id?: unknown })?.id; noteCall(id); if (typeof id === "string") ids.push(`c:${id}`) }
      if (role === "tool") { noteResult(m.tool_call_id); if (typeof m.tool_call_id === "string") ids.push(`r:${m.tool_call_id}`) }
      // Anthropic Messages: content[] tool_use / tool_result.
      if (Array.isArray(m.content)) {
        for (const block of m.content) {
          const b = block as Record<string, unknown>
          if (b?.type === "tool_use") { noteCall(b.id); if (typeof b.id === "string") ids.push(`c:${b.id}`) }
          else if (b?.type === "tool_result") { noteResult(b.tool_use_id); if (typeof b.tool_use_id === "string") ids.push(`r:${b.tool_use_id}`) }
        }
      }
      skel(role, role === "system" ? "" : textOf(m.content), ids)
    }
  }
  if (Array.isArray(body.input)) {
    for (const raw of body.input) {
      const item = raw as Record<string, unknown>
      const type = String(item?.type ?? item?.role ?? "?")
      if (item?.type === "function_call") { noteCall(item.call_id); skel("function_call", String(item.name ?? ""), [`c:${String(item.call_id)}`]); continue }
      if (item?.type === "function_call_output") { noteResult(item.call_id); skel("function_call_output", typeof item.output === "string" ? item.output : "", [`r:${String(item.call_id)}`]); continue }
      if (item?.type === "reasoning" || item?.type === "compaction") continue
      skel(type, textOf(item.content), [])
    }
  }
  const unansweredCalls = calls.filter(id => !answered.has(id))
  const maxRaw = body.max_tokens ?? body.max_output_tokens ?? body.max_completion_tokens
  return {
    bytes,
    model: typeof body.model === "string" ? body.model : null,
    maxOutput: typeof maxRaw === "number" ? maxRaw : null,
    functionTools: functionToolNames(body.tools),
    imageCount: countImages(body.messages ?? body.input ?? []),
    calls, results, orphanResults, unansweredCalls,
    skeleton: shortHash(skeleton.join("\n")) + `#${skeleton.length}`,
  }
}

/* ------------------------------------------------------------------------- */
/* Допуск попытки                                                              */
/* ------------------------------------------------------------------------- */

export interface AttemptAdmissionState {
  /** Форма первой допущенной попытки (эталон для повторов). */
  first?: BodyShape
}

/**
 * Проверка одной сетевой попытки. Бросает `RequestAdmissionError` — тело не
 * отправляется. `reserve(tokens, info)` возвращает причину отказа бюджета
 * или null (резерв принят).
 */
export function admitNetworkAttempt(
  prepared: PreparedRequest,
  body: Record<string, unknown>,
  info: AttemptInfo,
  state: AttemptAdmissionState,
  reserve?: (tokens: number, info: AttemptInfo) => string | null,
): BodyShape {
  const shape = inspectProviderBody(body)
  const reject = (code: ConstructorParameters<typeof RequestAdmissionError>[0], message: string): never => {
    throw new RequestAdmissionError(code, `${info.index ? `повтор адаптера #${info.index}` : "запрос"} не отправлен: ${message}`, info.index, info.sentAttempts)
  }
  if (shape.bytes > prepared.maxRequestBytes) reject("body-bytes", `тело ${shape.bytes} байт больше допустимого ${prepared.maxRequestBytes}`)
  if (shape.orphanResults.length) reject("protocol", `результаты без предшествующего вызова: ${shape.orphanResults.slice(0, 3).join(", ")}`)
  if (shape.unansweredCalls.length) reject("protocol", `вызовы инструментов без результата: ${shape.unansweredCalls.slice(0, 3).join(", ")}`)
  if (prepared.model && shape.model && shape.model !== prepared.model) reject("changed-after-review", `модель ${shape.model} ≠ подготовленной ${prepared.model}`)
  if (prepared.maxOutputTokens !== null && shape.maxOutput !== null && shape.maxOutput > prepared.maxOutputTokens) reject("changed-after-review", `выходной лимит ${shape.maxOutput} > подготовленного ${prepared.maxOutputTokens}`)
  const extraTools = shape.functionTools.filter(name => !prepared.toolNames.has(name))
  if (extraTools.length) reject("changed-after-review", `в теле схемы вне подготовленного набора: ${extraTools.slice(0, 3).join(", ")}`)
  if (shape.imageCount > prepared.imageCount) reject("changed-after-review", `изображений в теле ${shape.imageCount} > подготовленных ${prepared.imageCount}`)
  // Оценка входа попытки: подготовленная оценка × отношение размеров тел.
  const firstBytes = state.first?.bytes ?? shape.bytes
  const estimate = prepared.inputEstimate === null ? null : Math.ceil(prepared.inputEstimate * Math.max(1, shape.bytes / Math.max(1, firstBytes)))
  if (estimate !== null && prepared.inputLimit !== null && estimate > prepared.inputLimit) reject("window", `оценка входа ${estimate} > окна ${prepared.inputLimit}`)
  if (info.index > 0 && state.first && prepared.reviewed && shape.skeleton !== state.first.skeleton) {
    reject("changed-after-review", "повтор адаптера меняет состав, проверенный пользователем (сообщения/вызовы/изображения) — нужен новый review")
  }
  if (reserve && estimate !== null) {
    const refusal = reserve(estimate, info)
    if (refusal) reject("budget", refusal)
  }
  if (!state.first) state.first = shape
  return shape
}
