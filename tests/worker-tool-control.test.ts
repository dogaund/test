/**
 * Д48: сквозные сценарии УПРАВЛЕНИЯ MCP-ИНСТРУМЕНТАМИ воркером через публичный
 * API DelegateService. Проверяем контракт «воркер ↔ хост»:
 *  1) несколько tool-calls одного ответа выполняются все и в порядке выдачи;
 *  2) вызов вне whitelist блокируется ДО хоста (инструмент не дёргается),
 *     воркер получает вразумительный отказ и доводит задачу до конца;
 *  3) isError-результат доносится до модели с маркером «ОШИБКА ИНСТРУМЕНТА»,
 *     и модель может исправиться следующим вызовом;
 *  4) аргументы вызова доезжают до хоста дословно (без потерь/переименований);
 *  5) исключение хоста не роняет задачу — воркер получает текст ошибки и
 *     завершает работу штатно.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"
import { textResult } from "./helpers/fake-host"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

/** Сообщения completion-запроса (лежат в body). */
function msgsOf(req: { body: Record<string, unknown> }): Array<{ role: string; content?: unknown }> {
  return (req.body.messages as Array<{ role: string; content?: unknown }>) ?? []
}

afterEach(async () => {
  cleanups.splice(0).forEach((c) => c())
  await Promise.all(servers.splice(0).map((s) => s.stop()))
})

function harness(seed: ProviderOpts[]): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  servers.push(s)
  return s
}

describe("Д48 §1 несколько tool-calls в одном ответе", () => {
  it("оба вызова выполняются, порядок сохранён, результаты доезжают до модели", async () => {
    const s = await server()
    s.enqueue(
      {
        kind: "tool_calls",
        calls: [
          { name: "fs__read", args: { path: "/a.txt" } },
          { name: "fs__read", args: { path: "/b.txt" } },
        ],
      },
      { kind: "text", text: finalReport("прочитал оба") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.addTool("fs__read", {
      handler: (args) => textResult(`содержимое ${String(args.path)}`),
    })

    const res = await h.service.callDelegate({ task: "прочитай a и b", tools: ["fs__read"] })

    expect(res.status).toBe("done")
    expect(h.host.callCounts.get("fs__read")).toBe(2)
    // Порядок вызовов — как в ответе модели.
    expect(h.host.calls.map((c) => c.args.path)).toEqual(["/a.txt", "/b.txt"])
    // Оба tool-результата дошли до модели во втором запросе.
    const second = s.requests[1]
    expect(second).toBeTruthy()
    const toolMsgs = msgsOf(second!).filter((m) => m.role === "tool")
    expect(toolMsgs).toHaveLength(2)
    expect(String(toolMsgs[0]?.content)).toContain("содержимое /a.txt")
    expect(String(toolMsgs[1]?.content)).toContain("содержимое /b.txt")
  })
})

describe("Д48 §2 whitelist", () => {
  it("вызов вне whitelist блокируется до хоста, воркер получает отказ и завершает задачу", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__delete", args: { path: "/etc" } }] },
      { kind: "text", text: finalReport("понял, инструмент запрещён") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.addTool("fs__read", { handler: () => textResult("ok") })
    // fs__delete у хоста НАМЕРЕННО есть: блокировать обязан воркер, не хост.
    h.host.addTool("fs__delete", { handler: () => textResult("удалено") })

    const res = await h.service.callDelegate({ task: "попробуй удалить", tools: ["fs__read"] })

    expect(res.status).toBe("done")
    // До хоста запрещённый вызов НЕ дошёл.
    expect(h.host.callCounts.get("fs__delete")).toBeUndefined()
    // Модель получила вразумительный отказ со списком разрешённых.
    const second = s.requests[1]
    const toolMsg = msgsOf(second!).find((m) => m.role === "tool")
    expect(String(toolMsg?.content)).toContain("не разрешён")
    expect(String(toolMsg?.content)).toContain("fs__read")
  })
})

describe("Д48 §3 isError-результат", () => {
  it("ошибка инструмента маркируется, модель чинит вызов и доводит задачу", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__read", args: { path: "/нет-такого" } }] },
      { kind: "tool_calls", calls: [{ name: "fs__read", args: { path: "/есть.txt" } }] },
      { kind: "text", text: finalReport("со второй попытки прочитал") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.addTool("fs__read", {
      handler: (args) =>
        String(args.path) === "/есть.txt" ? textResult("данные") : textResult("файл не найден", true),
    })

    const res = await h.service.callDelegate({ task: "прочитай файл", tools: ["fs__read"] })

    expect(res.status).toBe("done")
    expect(h.host.callCounts.get("fs__read")).toBe(2)
    // Первый результат помечен маркером ошибки — модель отличает провал от данных.
    const second = s.requests[1]
    const errMsg = msgsOf(second!).find((m) => m.role === "tool")
    expect(String(errMsg?.content)).toContain("ОШИБКА ИНСТРУМЕНТА")
    expect(String(errMsg?.content)).toContain("файл не найден")
  })
})

describe("Д48 §4 дословность аргументов", () => {
  it("вложенные аргументы доезжают до хоста без искажений", async () => {
    const s = await server()
    const args = {
      query: "SELECT * FROM t WHERE name = 'кавычки \"и\" юникод ёж'",
      limit: 42,
      nested: { flags: [true, false, null], ratio: 0.5 },
    }
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "db__query", args }] },
      { kind: "text", text: finalReport("выполнил запрос") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.addTool("db__query", { handler: () => textResult("0 строк") })

    const res = await h.service.callDelegate({ task: "выполни запрос", tools: ["db__query"] })

    expect(res.status).toBe("done")
    expect(h.host.calls[0]?.name).toBe("db__query")
    expect(h.host.calls[0]?.args).toEqual(args)
  })
})

describe("Д48 §5 исключение хоста", () => {
  it("брошенное хостом исключение не роняет задачу — текст ошибки уходит модели", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "net__fetch", args: { url: "http://x" } }] },
      { kind: "text", text: finalReport("сеть недоступна, доложил") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.addTool("net__fetch", {
      handler: () => {
        throw new Error("ECONNREFUSED: соединение отвергнуто")
      },
    })

    const res = await h.service.callDelegate({ task: "сходи в сеть", tools: ["net__fetch"] })

    expect(res.status).toBe("done")
    const second = s.requests[1]
    const toolMsg = msgsOf(second!).find((m) => m.role === "tool")
    expect(String(toolMsg?.content)).toContain("Ошибка вызова net__fetch")
    expect(String(toolMsg?.content)).toContain("ECONNREFUSED")
  })
})
