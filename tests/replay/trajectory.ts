/**
 * Реплей-стенд ARCH7: разбор траектории живого прогона (bench/hub-agent.mjs,
 * MCP_BENCH_TRAJECTORY_FILE) в сценарий модели и очередь результатов
 * инструментов.
 *
 * Граница ответа модели — `llm-wait` (хаб испускает его перед каждым
 * запросом). Если в записи нет `llm-wait`, граница — первый `tool-start`
 * или `assistant-text` после `tool-end` (новый ответ модели после
 * результатов инструментов).
 *
 * Если хаб писал события `model-call` (MCP_HUB_TRACE_MODEL_CALLS=1), сценарий
 * берётся ТОЛЬКО из них: один шаг = один основной запрос, текст и вызовы
 * инструментов как вернула модель. Эвристики выше тогда не используются, а
 * реплей обязан воспроизвести ровно столько же запросов (source "model-call").
 */
import type { ToolCall } from "@/lib/mcp-hub/delegate/llm-client"

export interface ReplayStep { text: string; toolCalls: ToolCall[] }
export interface RecordedTool {
  name: string; args: Record<string, unknown>; ok: boolean; result: string
  /** Живой вызов изменил файлы проекта (tool-end нёс fileDiff). */
  wrote?: boolean
}
export interface Trajectory {
  steps: ReplayStep[]
  /** Результаты по имени инструмента — в порядке записи. */
  tools: Map<string, RecordedTool[]>
  /** Сколько ходов (turn-start) было в живом прогоне: 1 + автопродолжения. */
  turns: number
  /** Тип каждого хода из turn-start (user, auto-continuation, …). */
  turnKinds: string[]
  /** Каталог проекта живого прогона (из путей в аргументах), если найден. */
  liveDir: string | null
  /** Откуда сценарий: точные события model-call или восстановление по стриму. */
  source: "model-call" | "stream"
}

interface RawEvent { type: string; [k: string]: unknown }

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>
  if (typeof raw !== "string") return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function parseTrajectory(jsonl: string): Trajectory {
  const events: RawEvent[] = []
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line) as RawEvent) } catch { /* битая строка — пропуск */ }
  }
  // Порядок хода — по eventId (старые записи писали события снапшота в конец).
  if (events.every(e => typeof e.eventId === "number")) events.sort((a, b) => (a.eventId as number) - (b.eventId as number))
  const hasWait = events.some(e => e.type === "llm-wait")
  const steps: ReplayStep[] = []
  const tools = new Map<string, RecordedTool[]>()
  const pendingArgs = new Map<string, { name: string; args: Record<string, unknown> }>()
  const turnKinds: string[] = []
  let current: ReplayStep | null = null
  let afterToolEnd = false
  const previews = new Map<ReplayStep, string>()
  const open = () => { current = { text: "", toolCalls: [] }; steps.push(current); afterToolEnd = false }

  for (const e of events) {
    switch (e.type) {
      case "turn-start":
        turnKinds.push(typeof e.kind === "string" ? e.kind : "user")
        current = null
        break
      case "llm-wait":
        // Хаб шлёт llm-wait и перед запросом к модели, и после её ответа
        // (ожидание фазы инструментов, до tool-start). Новый шаг — только
        // новый запрос: первый в ходе или первый после выполненных инструментов.
        if (!current || afterToolEnd) open()
        break
      case "assistant-preview":
        // Накопленный стрим: последний непустой снимок — текст ответа, если
        // assistant-text для этого ответа не пришёл (финальный ответ хода).
        if (current && typeof e.text === "string" && e.text) previews.set(current, e.text)
        break
      case "assistant-text":
        if (!current || (!hasWait && afterToolEnd)) open()
        current!.text += typeof e.text === "string" ? e.text : ""
        break
      case "tool-start": {
        if (!current || (!hasWait && afterToolEnd)) open()
        const id = typeof e.callId === "string" ? e.callId : `c${steps.length}-${current!.toolCalls.length}`
        const name = String(e.name ?? "")
        const args = parseArgs(e.args)
        current!.toolCalls.push({ id, name, arguments: args })
        pendingArgs.set(id, { name, args })
        break
      }
      case "tool-end": {
        const id = typeof e.callId === "string" ? e.callId : ""
        // tool-start внутренних инструментов (tasks__*, notes__*) в живом
        // стриме бывает потерян: вызов восстанавливается по tool-end, иначе
        // реплей не «попросит» этот инструмент и сценарий разойдётся.
        if (!pendingArgs.has(id) && e.name) {
          if (!current || (!hasWait && afterToolEnd)) open()
          const cid = id || `c${steps.length}-${current!.toolCalls.length}`
          const fromArgs = parseArgs(e.args)
          current!.toolCalls.push({ id: cid, name: String(e.name), arguments: fromArgs })
          pendingArgs.set(cid, { name: String(e.name), args: fromArgs })
        }
        const name = String(e.name ?? pendingArgs.get(id)?.name ?? "")
        const list = tools.get(name) ?? []
        list.push({ name, args: pendingArgs.get(id)?.args ?? {}, ok: e.ok !== false, result: typeof e.result === "string" ? e.result : JSON.stringify(e.result ?? ""), wrote: typeof e.fileDiff === "string" && e.fileDiff.length > 0 })
        tools.set(name, list)
        afterToolEnd = true
        break
      }
      default:
        break
    }
  }
  // Пустые ответы (llm-wait без текста и вызовов — ретраи) не несут сценария.
  for (const s of steps) if (!s.text && previews.has(s)) s.text = previews.get(s)!
  const meaningful = steps.filter(s => s.text || s.toolCalls.length)
  // Стенд создаёт проект во временном каталоге mcp-ab-*; в реплее он другой,
  // и аргументы (пути apply_patch/read_file_range) нужно перенаправить.
  const liveDir = /(?:[A-Za-z]:)?(?:[\\/][^\s"'\\/]+)*?[\\/]mcp-ab-[A-Za-z0-9_]+/.exec(jsonl)?.[0] ?? null
  const calls = events.filter(e => e.type === "model-call")
  if (calls.length) {
    const exact: ReplayStep[] = calls.map(e => ({
      text: typeof e.text === "string" ? e.text : "",
      toolCalls: Array.isArray(e.toolCalls) ? (e.toolCalls as ToolCall[]).map(c => ({ id: String(c.id), name: String(c.name), arguments: parseArgs(c.arguments) })) : [],
    }))
    return { steps: exact, tools, turns: Math.max(1, turnKinds.length), turnKinds, liveDir, source: "model-call" }
  }
  return { steps: meaningful, tools, turns: Math.max(1, turnKinds.length), turnKinds, liveDir, source: "stream" }
}
