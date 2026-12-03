/**
 * Д42: переносимость разбора «мышления» reasoning-моделей между провайдерами.
 *
 * Стандарт OpenAI поля рассуждения не описывает, поэтому провайдеры зовут его
 * по-разному: Groq — `reasoning`; NVIDIA NIM, DeepSeek, Qwen —
 * `reasoning_content`; OpenRouter добавляет массив `reasoning_details`. А
 * эндпоинт на vLLM/llama.cpp, поднятый БЕЗ `--reasoning-parser`, вообще не
 * выносит рассуждение в отдельное поле и оставляет его в `content` тегами
 * <think>…</think>.
 *
 * Последний случай был ТИХИМ дефектом: `extractJsonObject` берёт ПЕРВЫЙ
 * сбалансированный {…}, а первым идёт ЧЕРНОВОЙ json из рассуждения. Хаб
 * выполнял не тот вызов инструмента и об ошибке не сообщал.
 */
import { describe, it, expect, afterEach } from "vitest"
import {
  createWorkerClient,
  extractJsonObject,
  pickReasoning,
  splitHarmonyChannels,
  splitLeadingReasoning,
} from "@/lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { FakeLLMServer } from "./helpers/fake-llm-server"

const servers: FakeLLMServer[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop()
})

async function server(protocol: "openai" | "anthropic" = "openai"): Promise<FakeLLMServer> {
  const s = new FakeLLMServer(protocol)
  await s.start()
  servers.push(s)
  return s
}

function providerFor(s: FakeLLMServer, protocol: "openai" | "anthropic" = "openai") {
  return validateProvider({
    id: "p",
    protocol,
    baseUrl: s.baseUrl,
    model: "fake-model",
    limits: { requestTimeoutMs: 60_000, maxConcurrent: 2, rpm: 0 },
  })!
}

/** Ответ с ЧЕРНОВЫМ вызовом внутри <think> и настоящим — после него. */
const LEAKED =
  '<think>Надо вызвать инструмент. Наверное {"tool":"fs__read","args":{"path":"ЧЕРНОВИК.txt"}} ' +
  "подойдёт. Хотя нет, пользователь просил другой файл.</think>\n" +
  '{"tool":"fs__read","args":{"path":"НАСТОЯЩИЙ.txt"}}'

const REAL = { tool: "fs__read", args: { path: "НАСТОЯЩИЙ.txt" } }

describe("Д42: <think> инлайном в content (провайдер без reasoning-парсера)", () => {
  it("JSON-ответ: берётся настоящий вызов, а не черновик из рассуждения", async () => {
    const s = await server("openai")
    s.enqueue({ kind: "text", text: LEAKED })
    const res = await createWorkerClient(providerFor(s)).complete({
      messages: [{ role: "user", content: "прочитай файл" }],
    })
    // Главное: рассуждение НЕ попало в text, поэтому первый json — настоящий.
    expect(res.text).not.toContain("<think>")
    expect(extractJsonObject(res.text)).toEqual(REAL)
  })

  it("SSE-ответ: тот же разбор при склейке дельт", async () => {
    const s = await server("openai")
    s.enableStreaming(5, 1)
    s.enqueue({ kind: "text", text: LEAKED })
    const res = await createWorkerClient(providerFor(s)).complete({
      messages: [{ role: "user", content: "прочитай файл" }],
    })
    expect(res.text).not.toContain("<think>")
    expect(extractJsonObject(res.text)).toEqual(REAL)
  })

  it("ответ ЦЕЛИКОМ в <think> — не теряется (аварийный запас Д36)", async () => {
    const s = await server("openai")
    s.enqueue({ kind: "text", text: '<think>{"summary":"единственный","steps":[]}</think>' })
    const res = await createWorkerClient(providerFor(s)).complete({
      messages: [{ role: "user", content: "?" }],
    })
    // Иначе хаб получил бы "" и пошёл слать холостые ре-промпты.
    expect(extractJsonObject(res.text)).toEqual({ summary: "единственный", steps: [] })
  })

  it("незакрытый <think> (обрыв генерации) — ответ тоже не теряется", async () => {
    const s = await server("openai")
    s.enqueue({ kind: "text", text: '<think>рассуждаю… {"summary":"обрыв","steps":[]}' })
    const res = await createWorkerClient(providerFor(s)).complete({
      messages: [{ role: "user", content: "?" }],
    })
    expect(extractJsonObject(res.text)).toEqual({ summary: "обрыв", steps: [] })
  })

  it("обычный ответ без тегов не портится", async () => {
    const s = await server("openai")
    s.enqueue({ kind: "text", text: '{"summary":"чисто","steps":[]}' })
    const res = await createWorkerClient(providerFor(s)).complete({
      messages: [{ role: "user", content: "?" }],
    })
    expect(res.text).toBe('{"summary":"чисто","steps":[]}')
  })
})

describe("Д42: splitLeadingReasoning — границы применимости", () => {
  it("режет ведущий блок и отдаёт рассуждение отдельно", () => {
    const r = splitLeadingReasoning("<think>думаю</think>ответ")
    expect(r).toEqual({ text: "ответ", reasoning: "думаю" })
  })

  it("принимает <thinking> и <reasoning>, регистр не важен", () => {
    expect(splitLeadingReasoning("<Thinking>д</Thinking>о").text).toBe("о")
    expect(splitLeadingReasoning("<reasoning>д</reasoning>о").text).toBe("о")
  })

  it("НЕ трогает тег в середине ответа: это текст модели, а не рассуждение", () => {
    // Иначе мы срезали бы часть настоящего ответа у модели, которая
    // рассказывает про сами теги.
    const src = 'Ответ: тег <think> означает рассуждение.'
    expect(splitLeadingReasoning(src)).toEqual({ text: src, reasoning: "" })
  })

  it("незакрытый блок целиком считается рассуждением", () => {
    expect(splitLeadingReasoning("<think>оборвалось")).toEqual({ text: "", reasoning: "оборвалось" })
  })
})

describe("Д42: pickReasoning — имена полей у разных провайдеров", () => {
  it("groq: reasoning", () => {
    expect(pickReasoning({ reasoning: "р" })).toBe("р")
  })

  it("nvidia nim / deepseek / qwen: reasoning_content", () => {
    expect(pickReasoning({ reasoning_content: "р" })).toBe("р")
  })

  it("openrouter: структурный массив reasoning_details", () => {
    expect(
      pickReasoning({ reasoning_details: [{ type: "reasoning.text", text: "часть1" }, { text: "часть2" }] }),
    ).toBe("часть1часть2")
  })

  it("нет рассуждения — пустая строка, а не падение", () => {
    expect(pickReasoning(undefined)).toBe("")
    expect(pickReasoning({ content: "текст" })).toBe("")
    expect(pickReasoning({ reasoning: 42 })).toBe("")
  })
})

describe("Д47: полный набор reasoning-тегов и канальный формат Harmony", () => {
  it("автоопределение понимает все реальные семейства тегов", () => {
    // think (DeepSeek-R1/Qwen3/GLM), thinking, reasoning, reason, thought (Gemma/Granite), seed:think (Seed-OSS)
    for (const tag of ["think", "thinking", "reasoning", "reason", "thought", "seed:think"]) {
      const r = splitLeadingReasoning(`<${tag}>черновик {"a":1}</${tag}>ответ {"b":2}`)
      expect(r.reasoning, `тег <${tag}>: рассуждение`).toBe('черновик {"a":1}')
      expect(r.text, `тег <${tag}>: текст`).toBe('ответ {"b":2}')
    }
  })

  it("незакрытый тег любого семейства → весь остаток это рассуждение", () => {
    const r = splitLeadingReasoning("<thought>обрыв стрима без закрытия")
    expect(r.text).toBe("")
    expect(r.reasoning).toBe("обрыв стрима без закрытия")
  })

  it("Harmony (gpt-oss без серверного парсера): analysis → рассуждение, final → ответ", () => {
    const raw =
      '<|channel|>analysis<|message|>прикинем: нужен вызов fs__read<|end|>' +
      '<|start|>assistant<|channel|>final<|message|>{"summary":"готово","steps":[]}<|return|>'
    const r = splitHarmonyChannels(raw)
    expect(r.reasoning).toBe("прикинем: нужен вызов fs__read")
    expect(extractJsonObject(r.text)).toEqual({ summary: "готово", steps: [] })
    // И через общий авто-путь — тот же результат (ветка HARMONY_MARK).
    const auto = splitLeadingReasoning(raw)
    expect(auto.text).toBe(r.text)
    expect(auto.reasoning).toBe(r.reasoning)
  })

  it("Harmony: commentary тоже рассуждение; без final текста нет", () => {
    const r = splitHarmonyChannels("<|channel|>commentary<|message|>к сведению<|end|>")
    expect(r.reasoning).toBe("к сведению")
    expect(r.text).toBe("")
  })

  it("обычный текст с | внутри — НЕ принимается за Harmony", () => {
    const r = splitLeadingReasoning("просто текст с | вертикальной чертой")
    expect(r.text).toBe("просто текст с | вертикальной чертой")
    expect(r.reasoning).toBe("")
  })

  it("сквозной: vLLM-стиль <thought> в content — черновой json НЕ путается с ответом", async () => {
    const s = await server("openai")
    s.enqueue({
      kind: "text",
      text: '<thought>сначала думал {"summary":"ЧЕРНОВИК","steps":[]}</thought>{"summary":"ИТОГ","steps":[]}',
    })
    const res = await createWorkerClient(providerFor(s, "openai")).complete({
      messages: [{ role: "user", content: "?" }],
    })
    expect(extractJsonObject(res.text)).toEqual({ summary: "ИТОГ", steps: [] })
    expect(res.reasoning).toContain("ЧЕРНОВИК")
  })
})

describe("Д42: протокол anthropic — блок thinking", () => {
  it("ответ только в блоке thinking не теряется", async () => {
    const s = await server("anthropic")
    s.enqueue({ kind: "reasoning_only", reasoning: '{"summary":"из thinking","steps":[]}', field: "thinking" })
    const res = await createWorkerClient(providerFor(s, "anthropic")).complete({
      messages: [{ role: "user", content: "?" }],
    })
    expect(extractJsonObject(res.text)).toEqual({ summary: "из thinking", steps: [] })
  })
})
