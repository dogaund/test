import { describe, expect, it, afterAll } from "vitest"
import fs, { mkdtempSync } from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"
import { WorkerSession } from "@/lib/mcp-hub/delegate/worker"
import { CONTEXT_TABLE } from "@/lib/mcp-hub/agent/core/policy/table"
import { ProviderError, type ChatMessage, type ToolCall, type ToolDef, type WorkerCompletion, type WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { browserPanelContext } from "@/lib/mcp-hub/agent/browser-panel-context"
import { closeCodeIndexes } from "@/lib/mcp-hub/code-index/service"
import { resultKind } from "@/lib/mcp-hub/agent/context-result"
import { refreshFileObservations } from "@/lib/mcp-hub/agent/file-observations"
import type { ContextPolicyResult } from "@/lib/mcp-hub/agent/context-policy"
import { mkCompletion } from "./helpers/session-fixtures"

/**
 * [session] ARCH5 §3.3.2: дочерний воркер — адаптер роли «subagent» над
 * ОБЩИМ рантаймом (step-kernel + completeWithAdmission + ToolCatalog).
 * Закрепляет то, что воркер получил от единого ядра: матрицу доступа,
 * общий цикл итераций и отказ бюджета без транспорта.
 */

const READ: ToolDef = { name: "fsx__read_file", description: "read file", inputSchema: { type: "object" } }

function mkHost(defs: ToolDef[], results: Record<string, HostToolResult> = {}) {
  const calls: string[] = []
  const host: DelegateHost = {
    async runTool(name) {
      calls.push(name)
      return results[name] ?? { content: [{ type: "text", text: "data" }], isError: false }
    },
    resolveToolDefs: () => defs,
    isScreenshotTool: () => false,
    storeArtifact: () => null,
    readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  return { host, calls }
}

const reply = (text: string, toolCalls: ToolCall[] = []): WorkerCompletion =>
  ({ text, toolCalls, usage: { inputTokens: 5, outputTokens: 1 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }) as WorkerCompletion

function mkClient(script: (n: number) => WorkerCompletion) {
  let n = 0
  const client: WorkerLLMClient = {
    provider: { id: "p" } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    complete: async () => script(++n),
    probe: async () => ({ ttftMs: null, genMs: null, outputTokens: 0 }),
  }
  return { client, requests: () => n }
}

function session(client: WorkerLLMClient, host: DelegateHost, over: { maxIterations?: number; maxInputTokens?: number } = {}) {
  return new WorkerSession(client, host, {
    request: { task: "Сделай задачу" }, visionMode: "none", toolCalling: "native",
    maxIterations: over.maxIterations ?? 6, maxOutputTokens: 1024, autoCompressHistory: false, contextTokens: 32_768,
    signal: new AbortController().signal,
    ...(over.maxInputTokens === undefined ? {} : { maxInputTokens: over.maxInputTokens }),
  })
}

const toolMessages = (svc: WorkerSession) => (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { messages: ChatMessage[] }).messages.filter(m => m.role === "tool")
const FINAL = '{"summary":"done","steps":[]}'

describe("[session] воркер на общем рантайме: ToolCatalog", () => {
  it.each([
    ["read_result (ARCH7 7.6: алиас recall — локальный recall воркера, хост не вызывается)", "read_result"],
    ["вложенное делегирование", "hub__delegate"],
  ])("%s отклоняется общей матрицей доступа даже из whitelist задачи; хост не вызывается", async (_name: string, toolName: string) => {
    const { host, calls } = mkHost([READ, { name: toolName, description: "x", inputSchema: { type: "object" } }])
    const { client } = mkClient(n => (n === 1 ? reply("call", [{ id: "c1", name: toolName, arguments: {} }]) : reply(FINAL)))
    const svc = session(client, host)
    const attempt = await svc.run()
    expect(attempt.report).not.toBeNull()
    expect(calls).toEqual([])
    const denied = toolMessages(svc).find(m => m.toolCallId === "c1")
    expect(denied?.content).toBeTruthy()
    expect(denied?.content).not.toContain("не разрешён для этой задачи")
  })

  it("инструмент вне whitelist задачи — понятный модели отказ со списком разрешённых", async () => {
    const { host, calls } = mkHost([READ])
    const { client } = mkClient(n => (n === 1 ? reply("call", [{ id: "c1", name: "fsx__write_file", arguments: { path: "/a" } }]) : reply(FINAL)))
    const svc = session(client, host)
    await svc.run()
    expect(calls).toEqual([])
    expect(toolMessages(svc).find(m => m.toolCallId === "c1")?.content).toContain("Разрешены: fsx__read_file")
  })
})

describe("[session] воркер на общем рантайме: step-kernel и допуск", () => {
  it("предел итераций попытки исчерпан → budgetExhausted (общий EXHAUSTED), а не ошибка", async () => {
    const { host } = mkHost([READ])
    // Разные аргументы — loop-guard не срабатывает: исчерпывается именно предел итераций.
    const { client, requests } = mkClient(n => reply("read", [{ id: `c${n}`, name: READ.name, arguments: { path: `/f${n}.ts` } }]))
    const svc = session(client, host, { maxIterations: 3 })
    const attempt = await svc.run()
    expect(attempt).toMatchObject({ report: null, jsonError: null, budgetExhausted: true })
    expect(requests()).toBe(3)
    expect(svc.iterations).toBe(3)
  })

  it("потолок входа задачи (maxInputTokens) — отказ ДО транспорта: 0 запросов, итерация не засчитана", async () => {
    const { host } = mkHost([READ])
    const { client, requests } = mkClient(() => reply(FINAL))
    const svc = session(client, host, { maxInputTokens: 1 })
    const attempt = await svc.run()
    expect(attempt.budgetExhausted).toBe(true)
    expect(requests()).toBe(0)
    expect(svc.iterations).toBe(0)
  })

  it("два пустых ответа подряд → ProviderError 502 «empty-response» (лестница сервиса), одна осечка прощается", async () => {
    const { host } = mkHost([READ])
    const forgiven = mkClient(n => (n === 1 ? reply("") : reply(FINAL)))
    expect((await session(forgiven.client, host).run()).report).not.toBeNull()
    const failing = mkClient(() => reply(""))
    const error = await session(failing.client, host).run().then(() => null, (e: unknown) => e)
    expect(error).toBeInstanceOf(ProviderError)
    expect((error as ProviderError).status).toBe(502)
  })

  it("ответ только текстом проходит политику отчёта роли: невалидный JSON → один ре-промпт, затем jsonError", async () => {
    const { host } = mkHost([READ])
    const { client, requests } = mkClient(() => reply("просто проза без JSON"))
    const attempt = await session(client, host).run()
    expect(attempt.jsonError).toContain("невалидный финальный JSON")
    expect(requests()).toBe(2)
  })
})

/* ARCH5 §4.2: кейсы, перенесённые из хронологических файлов (каждый — в своей обёртке со своими хелперами). */

describe("из audit-c22-tools", () => {

afterAll(async () => { await closeCodeIndexes() })

const READ: ToolDef = { name: "fsx__read_file", description: "read file", inputSchema: { type: "object" } }

function mkHost(toolResults: Record<string, HostToolResult>, log?: Array<{ name: string; at: number }>): DelegateHost {
  return {
    async runTool(name) {
      log?.push({ name, at: Date.now() })
      const r = toolResults[name]
      if (!r) return { content: [{ type: "text", text: `нет мока: ${name}` }], isError: true }
      return r
    },
    resolveToolDefs: () => [READ],
    isScreenshotTool: () => false,
    storeArtifact: () => null,
    readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
}

function session(client: WorkerLLMClient, host: DelegateHost, maxIterations = 12) {
  return new WorkerSession(client, host, {
    request: { task: "Keep exact requirement" }, visionMode: "none", toolCalling: "native",
    maxIterations, maxOutputTokens: 1024, autoCompressHistory: true, contextTokens: 32768,
    signal: new AbortController().signal,
  })
}

describe("B-15b: loop-guard v3 в воркере", () => {
  it("3 одинаковых провальных вызова: подсказка на 2-м, ProviderError на 3-м", async () => {
    // Идентификаторы вызовов уникальны, аргументы одинаковы.
    let seq = 0
    const client2: WorkerLLMClient = {
      provider: { id: "p" } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      complete: async () => {
        seq++
        return seq <= 3
          ? { text: "go", toolCalls: [{ id: `c${seq}`, name: "fsx__read_file", arguments: { path: "/x.ts" } }], usage: { inputTokens: 5, outputTokens: 1 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
          : { text: "done", toolCalls: [], usage: { inputTokens: 5, outputTokens: 1 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
      },
      probe: async () => ({ ttftMs: null, genMs: null, outputTokens: 0 }),
    }
    const host = mkHost({ "fsx__read_file": { content: [{ type: "text", text: "FAIL: something broke" }], isError: true } })
    const svc = session(client2, host)
    await expect(svc.run()).rejects.toThrow(/loop-guard/)
  })
})

describe("B-15c: параллельный префетч read-only префикса", () => {
  it("4 read-only вызова исполняются по одному разу, порядок сообщений детерминирован", async () => {
    const calls: Array<{ name: string; at: number }> = []
    const host = mkHost({
      "fsx__read_file": { content: [{ type: "text", text: "data" }], isError: false },
    }, calls)
    let seq = 0
    const client: WorkerLLMClient = {
      provider: { id: "p" } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      complete: async () => {
        seq++
        return seq === 1
          ? { text: "read all", toolCalls: [1, 2, 3, 4].map(n => ({ id: `p${n}`, name: "fsx__read_file", arguments: { path: `/f${n}.ts` } })), usage: { inputTokens: 5, outputTokens: 1 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
          : { text: '{"summary":"done","steps":[]}', toolCalls: [], usage: { inputTokens: 5, outputTokens: 1 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
      },
      probe: async () => ({ ttftMs: null, genMs: null, outputTokens: 0 }),
    }
    const svc = session(client, host)
    await svc.run()
    // Каждый инструмент исполнен РОВНО один раз (префетч + executeCall).
    expect(calls.length).toBe(4)
    const messages = (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { messages: ChatMessage[] }).messages
    const toolMessages = messages.filter(m => m.role === "tool")
    expect(toolMessages.map(m => m.toolCallId)).toEqual(["p1", "p2", "p3", "p4"])
  })
})

describe("B-15d: Skeleton Guard в воркере", () => {
  it("первое полное чтение крупного файла → авто-оглавление; повтор → полный текст", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "c22-skel-"))
    const big = ["// Большой файл для Skeleton Guard", ...Array.from({ length: 400 }, (_, i) => `processStep${i}(${i}); // шаг обработки данных номер ${i}`), ""].join("\n")
    fs.writeFileSync(path.join(root, "big.ts"), big)
    let seq = 0
    let firstResult = ""
    const client: WorkerLLMClient = {
      provider: { id: "p" } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      complete: async () => {
        seq++
        return seq <= 2
          ? { text: "read big file", toolCalls: [{ id: `s${seq}`, name: "fsx__read_file", arguments: { path: path.join(root, "big.ts") } }], usage: { inputTokens: 5, outputTokens: 1 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
          : { text: '{"summary":"done","steps":[]}', toolCalls: [], usage: { inputTokens: 5, outputTokens: 1 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
      },
      probe: async () => ({ ttftMs: null, genMs: null, outputTokens: 0 }),
    }
    const host = mkHost({ "fsx__read_file": { content: [{ type: "text", text: big }], isError: false } })
    const svc = session(client, host)
    await browserPanelContext.run({ caller: "worker", projectDir: root, dedupScope: "c22-skel" }, () => svc.run())
    const messages = (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { messages: ChatMessage[] }).messages
    const toolMessages = messages.filter(m => m.role === "tool" && m.toolName === "fsx__read_file")
    expect(toolMessages.length).toBe(2)
    firstResult = toolMessages[0].content
    expect(firstResult).toContain("Авто-оглавление")
    expect(toolMessages[1].content).toContain("processStep5")
    fs.rmSync(root, { recursive: true, force: true })
  })
})
})

describe("из tz13-c14-audit-fixes", () => {

// ---------------------------------------------------------------------------
// V4-2: типизированные капы свежего результата воркера
// ---------------------------------------------------------------------------

describe("V4-2: капы прибытия результата воркера", () => {
  it("значения из аудита: file 14k / command 4k / browser 3k / text 6k (строка профиля worker)", () => {
    expect(CONTEXT_TABLE.worker.arrivalCaps).toEqual({ file: 14_000, command: 4_000, browser: 3_000, text: 6_000 })
  })
  it("resultKind классифицирует инструменты в эти капы", () => {
    expect(resultKind("fs__run_command", "")).toBe("command")
    expect(resultKind("fs__read_text_file", "")).toBe("file")
    expect(resultKind("playwright__browser_snapshot", "")).toBe("browser")
    expect(resultKind("fs__grep_files", "")).toBe("list")
  })
})
})

describe("из tz13-c15-followup", () => {

// ---------------------------------------------------------------------------
// C14-4: конвейер WorkerSession.pushToolResult (дедуп >14k + recall)
// ---------------------------------------------------------------------------

/** Сценарий LLM-ответов воркера: два чтения одного файла, затем финальный отчёт. */
function scriptedWorkerClient(steps: Array<{ toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>; text?: string }>) {
  let i = 0
  return {
    provider: { id: "p", label: "P" } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete() {
      const step = steps[Math.min(i, steps.length - 1)]
      i++
      return {
        text: step.text ?? "",
        toolCalls: step.toolCalls ?? [],
        usage: { inputTokens: 100, outputTokens: 50 },
        finishReason: "stop" as const,
        timing: { ttftMs: 10, genMs: 20 } /* contract-cast: частичное поле «timing» стенда: сценарий читает лишь его часть */ as never,
      }
    },
    async probe() { return { ttftMs: 10, genMs: 20, outputTokens: 5 } },
  }
}

describe("c15 · C14-4: единый контур Ingest воркера — порядок и recall", () => {
  const BIG_FILE = ("содержимое большого модуля: функция, типы, тесты. ".repeat(2200))

  it("повторное чтение файла >14k дедуплицируется, оригинал доступен recall'у", async () => {
    const readCall = (id: string) => ({ id, name: "fs__read_text_file", arguments: { path: "/repo/big.ts" } })
    const client = scriptedWorkerClient([
      { toolCalls: [readCall("r1")] },
      { toolCalls: [readCall("r2")] },
      { text: JSON.stringify({ summary: "готово", steps: [{ n: 1, step: "чтение", done_when: "прочитано" }] }) },
    ])
    const host = {
      async runTool() {
        return { content: [{ type: "text" as const, text: BIG_FILE }], isError: false }
      },
      resolveToolDefs: () => [{ name: "fs__read_text_file", description: "читает файл", inputSchema: { type: "object" } }],
      isScreenshotTool: () => false,
      storeArtifact: () => null,
      readArtifact: () => null,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    const s = new WorkerSession(client /* contract-cast: частичный стенд аргумента new WorkerSession: заполнены только поля, которые читает сценарий */ as never, host /* contract-cast: частичный стенд аргумента new WorkerSession: заполнены только поля, которые читает сценарий */ as never, {
      request: { task: "Прочитай модуль и ответь", tools: ["fs__read_text_file"] },
      visionMode: "none",
      toolCalling: "native",
      maxIterations: 6,
      maxOutputTokens: 2048,
      autoCompressHistory: false,
      contextTokens: 200_000,
      signal: new AbortController().signal,
    })
    const attempt = await s.run()
    expect(attempt.summary).toBe("готово")
    const history = s.historySnapshot()
    const reads = history.filter(m => m.role === "tool" && m.toolName === "fs__read_text_file")
    expect(reads.length).toBe(2)
    const [first, second] = reads
    // Первое чтение >14k токенов: усечено окном с art_-указателем,
    // НО оригинал приложен (economyOriginals) — ключ дедупа рождается по
    // СЫРОМУ тексту, а не по окну (в c14 чистка шла уже после обрезки).
    expect(first!.economyArtifactId ?? "").toMatch(/^art_/)
    expect(first!.economyOriginals?.[0]?.content).toBe(BIG_FILE)
    // Второе чтение ТОГО ЖЕ файла — дедуп-указатель, а не второе окно:
    // в c14 порядок retrofit→ingest ломал ключ дедупа для больших файлов.
    expect(second!.content).toMatch(/файл не менялся с вызова #1/)
    expect(second!.economySource).toBeTruthy()
    expect(second!.economyOriginals?.[0]?.content).toBe(BIG_FILE)
    // Recall-источник: архив воркера хранит ПОЛНЫЙ оригинал под source:<id>
    // (в c14 ничего не архивировалось — recall внутри воркера гарантированно
    // промахивался, в отличие от session.ts).
    const sourceId = second!.economySource!
    const archived = s.historyArchive.search(`source:${sourceId}`, 1)[0]
    expect(archived).toBeTruthy()
    const original = JSON.parse(archived!.text) as ChatMessage
    expect(original.content).toBe(BIG_FILE)
  })
})
})

describe("из tz13-c21-audit-fixes", () => {

afterAll(async () => {
  await closeCodeIndexes()
})

/* ------------------ B2 (P1): ingest до saveArtifact --------------------- */

type Scripted = { text?: string; toolCalls?: ToolCall[] }


/* ------------------ B4 (P1): ingest на ошибочных ответах воркера -------- */

function workerCompletion(s: Scripted): WorkerCompletion {
  return mkCompletion(s)
}

let workerClientSeq = 0

function makeWorkerSession(script: Scripted[], hostResults: Record<string, HostToolResult>) {
  const client: WorkerLLMClient = {
    // Уникальный id: калибровка токенов кэшируется по provider.id:model.
    provider: { id: `worker-fake-${++workerClientSeq}`, label: "P", model: "m1" } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete() {
      return workerCompletion(script[Math.min(workerSessionSteps++, script.length - 1)])
    },
    async probe() {
      return { ttftMs: 10, genMs: 20, outputTokens: 5 }
    },
  }
  const host: DelegateHost = {
    async runTool(name) {
      const r = hostResults[name]
      if (!r) return { content: [{ type: "text", text: `нет мока: ${name}` }], isError: true }
      return r
    },
    resolveToolDefs: (defs: string[]) => defs.map(name => ({ name, description: name, inputSchema: { type: "object" } })),
    isScreenshotTool: () => false,
    storeArtifact: () => null,
    readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  const session = new WorkerSession(client, host, {
    request: { task: "прогнать тесты", context: "", tools: ["fsx__read_file"] },
    visionMode: "none",
    toolCalling: "native",
    maxIterations: 10,
    maxOutputTokens: 2048,
    autoCompressHistory: true,
    contextTokens: 32_768,
    signal: new AbortController().signal,
  })
  return session
}
let workerSessionSteps = 0

describe("c21 · B4/P1: воркер чистит ANSI в ошибочных результатах", () => {
  it("ошибка инструмента с ANSI-шумом проходит ingest-чистку", async () => {
    workerSessionSteps = 0
    const noisyError =
      "\u001b[31mFAIL\u001b[0m src/app.test.ts\n" +
      Array.from({ length: 120 }, (_, i) => `\u001b[2m  at line ${i} mock stack frame\u001b[0m`).join("\n")
    const session = makeWorkerSession(
      [
        { toolCalls: [{ id: "e1", name: "fsx__read_file", arguments: { path: "/proj/failing.ts" } }] },
        { text: "Файл битый, разбираюсь." },
      ],
      { "fsx__read_file": { content: [{ type: "text", text: noisyError }], isError: true } },
    )
    await session.run()
    const messages = (session as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { messages: ChatMessage[] }).messages
    const toolMsg = messages.find((m) => m.role === "tool")
    expect(toolMsg).toBeTruthy()
    expect(String(toolMsg!.content)).toContain("ОШИБКА ИНСТРУМЕНТА")
    // До фикса !isError пропускал ingest целиком: сырые ESC-коды ехали в окно.
    expect(String(toolMsg!.content)).not.toContain("\u001b[")
  })
})

/* ------------------ B8 (P2): Suffix-Cost воркера ------------------------- */

describe("c21 · B8/P2: staleTokens в policy воркера + защита кэша", () => {
  it("contextPolicy воркера видит staleTokens (причина stale-masking достижима)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "c21-b8-"))
    const file = path.join(root, "data.ts")
    fs.writeFileSync(file, "export const changed = 2\n")
    const bigStale = "export const changed = 1\n" + Array.from({ length: 1200 }, (_, i) => `уникальная строка чтения номер ${i} с данными`).join("\n")
    workerSessionSteps = 0
    const session = makeWorkerSession(
      [
        { toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: file } }] },
        { text: "Изучил данные." },
      ],
      { "fsx__read_file": { content: [{ type: "text", text: bigStale }], isError: false } },
    )
    await session.run()
    // Помечаем чтение устаревшим (файл на диске уже другой) и смотрим policy.
    const messages = (session as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { messages: ChatMessage[] }).messages
    const toolMsg = messages.find((m) => m.role === "tool")
    toolMsg!.economyFileSnapshots = [{ path: file, mtime: 1, size: 1, sha256: "старое" }]
    await refreshFileObservations([toolMsg!])
    const policy = (session as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { contextPolicy: ContextPolicyResult }).contextPolicy
    // staleTokens — входной стат: проверяем ДОСТУПНОСТЬ причины stale-masking
    // (раньше воркер не передавал staleTokens, и staleMasking был всегда false).
    expect(policy.staleMasking).toBe(true)
    expect(policy.reason).toBe("stale-masking")
  })
})
})
