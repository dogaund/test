/**
 * ARCH7 §8.3 X4, X7, X10 (этап 7.6b): эксперименты за флагами методик
 * (по умолчанию выключены; решение — живой A/B 7.7, строки в REPORT-ARCH7-AB.md).
 *
 *  - X4 script-tools: run_script в node:vm — цепочка чтений одним вызовом;
 *    инструменты — через тот же ToolCallPipeline: правила проекта и guards
 *    каталогов действуют внутри скрипта; запись и консоль — отказ; лимиты;
 *  - X7 phase-effort: разведка — low, план и правка — medium; явный выбор
 *    пользователя не меняется;
 *  - X10 structural-grep: grep_files mode "ast" — шаблон кода по TS/JS через
 *    имеющийся typescript; другие языки — честный отказ с подсказкой regex.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { runToolScript, type ScriptToolHost } from "@/lib/mcp-hub/script-tools"
import { experimentAgentTools } from "@/lib/mcp-hub/experiment-tools"
import { compileStructuralPattern } from "@/lib/mcp-hub/structural-grep"
import { buildNativeTools, grepFiles, type StructuralMatcher } from "@/lib/mcp-hub/native-tools"
import { turnReasoningEffort } from "@/lib/mcp-hub/agent/core/phase-effort"
import { DEFAULT_EXPERIMENTS, EXPERIMENT_NAMES } from "@/lib/mcp-hub/defaults/experiments"
import { ToolCallPipeline } from "@/lib/mcp-hub/pipeline/pipeline"
import { recentCalls } from "@/lib/mcp-hub/pipeline/call-journal"
import { browserPanelContext } from "@/lib/mcp-hub/agent/browser-panel-context"
import type { ChatMessage } from "@/lib/mcp-hub/protocol"
import { fakeHubPort, textOf } from "../helpers/fake-hub-port"

const LIMITS = { syncTimeoutMs: 200, wallTimeoutMs: 1_000, maxCalls: 3, maxOutputChars: 200 }

const echoHost = (log: string[] = []): ScriptToolHost => ({
  async call(name, args) { log.push(name); return { text: `${name}:${JSON.stringify(args)}`, isError: false } },
})

describe("методики X4/X7/X10 заведены и выключены по умолчанию", () => {
  it("имена в EXPERIMENT_NAMES, но не в DEFAULT_EXPERIMENTS", () => {
    for (const name of ["script-tools", "phase-effort", "structural-grep"] as const) {
      expect(EXPERIMENT_NAMES).toContain(name)
      expect(DEFAULT_EXPERIMENTS).not.toContain(name)
    }
  })

  it("схемы агента меняются только под флагами: run_script и grep_files mode", () => {
    const native = buildNativeTools()
    expect(experimentAgentTools(native, { scriptTools: false, structuralGrep: false })).toEqual(native)
    const on = experimentAgentTools(native, { scriptTools: true, structuralGrep: true })
    expect(on.map(tool => tool.name)).toContain("run_script")
    const grep = on.find(tool => tool.name === "grep_files")!
    expect((grep.inputSchema as { properties: Record<string, unknown> }).properties.mode).toEqual({ type: "string", enum: ["regex", "ast"] })
  })
})

describe("X4: run_script — песочница node:vm", () => {
  it("цепочка из трёх чтений одним вызовом; в ответе только напечатанное", async () => {
    const log: string[] = []
    const outcome = await runToolScript(`
      const a = await tools.call("grep_files", { path: ".", pattern: "foo" })
      const b = await tools.call("read_file_range", { path: "a.ts", offset: 1, limit: 5 })
      const c = await tools.call("code_outline", { path: "a.ts" })
      print(a.length > 0, b.startsWith("read_file_range"), c.split(":")[0])
    `, echoHost(log), { ...LIMITS, maxCalls: 5 })
    expect(outcome).toEqual({ text: "true true code_outline", calls: 3, isError: false })
    expect(log).toEqual(["grep_files", "read_file_range", "code_outline"])
  })

  it("запись, консоль и вложенные обёртки — отказ, который скрипт видит исключением", async () => {
    const denied = async (name: string, args: Record<string, unknown>) => (await runToolScript(`try { await tools.call(${JSON.stringify(name)}, ${JSON.stringify(args)}); print("ok") } catch (e) { print(e.message) }`, echoHost(), LIMITS)).text
    expect(await denied("apply_patch", { patch: "" })).toMatch(/нельзя вызывать/)
    expect(await denied("run_command", { command: "ls" })).toMatch(/нельзя вызывать/)
    expect(await denied("batch_call", { calls: [] })).toMatch(/нельзя вызывать/)
    expect(await denied("grep_files", { path: ".", pattern: "x" })).toBe("ok")
    const outcome = await runToolScript(`try { await tools.call("fs__write_file", { path: "x", content: "" }) } catch (e) { print("отказ: " + e.message) }`, echoHost(), LIMITS)
    expect(outcome.text).toMatch(/^отказ: run_script: fs__write_file — не чтение/)
  })

  it("лимиты: число вызовов, синхронный цикл, общее время, вывод", async () => {
    expect((await runToolScript(`for (let i = 0; i < 10; i++) await tools.call("grep_files", { path: ".", pattern: "x" })`, echoHost(), LIMITS)).text).toMatch(/больше 3 вызовов/)
    expect((await runToolScript(`while (true) {}`, echoHost(), LIMITS)).isError).toBe(true)
    const never: ScriptToolHost = { call: () => new Promise(() => undefined) }
    expect((await runToolScript(`await tools.call("grep_files", { path: ".", pattern: "x" })`, never, LIMITS)).text).toMatch(/превышено время/)
    expect((await runToolScript(`print("x".repeat(500))`, echoHost(), LIMITS)).text).toMatch(/вывод скрипта обрезан/)
  })

  it("tools.read: сырой текст файла без нумерации и хвоста read_file_range, с дочитыванием страниц (ревизия X4)", async () => {
    const pages: Record<number, string> = { 1: "    1  [1,\n\n[Показаны строки 1–1 из 2. Продолжение: offset=2]", 2: "    2  2]\n\n[Показаны строки 2–2, конец файла (2 строк)]" }
    const seen: unknown[] = []
    const host: ScriptToolHost = { call: async (name, args) => { seen.push([name, args.offset]); return { text: pages[Number(args.offset)], isError: false } } }
    const outcome = await runToolScript(`print(JSON.parse(await tools.read("data.json")).length)`, host, { ...LIMITS, maxCalls: 5 })
    expect(outcome).toEqual({ text: "2", calls: 2, isError: false })
    expect(seen).toEqual([["read_file_range", 1], ["read_file_range", 2]])
  })

  it("нет require/process/eval: только tools.call и print", async () => {
    expect((await runToolScript(`print(typeof require, typeof process)`, echoHost(), LIMITS)).text).toBe("undefined undefined")
    expect((await runToolScript(`eval("1")`, echoHost(), LIMITS)).isError).toBe(true)
    expect((await runToolScript(`new Function("return 1")()`, echoHost(), LIMITS)).isError).toBe(true)
  })

  it("инструменты — через ToolCallPipeline: guards каталогов и правила deny действуют внутри скрипта", async () => {
    const hub = fakeHubPort()
    hub.port.guardSettings = () => ({ allowedDirectories: ["/work/proj"], dirsEnforced: true, allowedOrigins: [], originsEnforced: false })
    const pipeline = new ToolCallPipeline(hub.port)
    const chatId = `x4-${Date.now()}`
    const store = { chatId, caller: "agent" as const, projectDir: "/work/proj", permissions: { deny: ["fs__list_directory(/work/proj/secret)"] } }
    const host: ScriptToolHost = {
      call: async (name, args) => {
        const result = await browserPanelContext.run(store, () => pipeline.run({ name, args, external: false, entry: "endpoint" }))
        return { text: textOf(result), isError: false }
      },
    }
    const outcome = await runToolScript(`
      print(await tools.call("fs__list_directory", { path: "/work/proj" }))
      for (const p of ["/etc", "/work/proj/secret"]) {
        try { await tools.call("fs__list_directory", { path: p }); print("пропущено " + p) } catch (e) { print("отказ " + p + ": " + e.message) }
      }
    `, host, { ...LIMITS, maxOutputChars: 2_000 })
    const lines = outcome.text.split("\n")
    expect(lines[0]).toContain("list_directory")
    expect(lines[1]).toMatch(/^отказ \/etc: Доступ запрещён: путь "\/etc" находится вне разрешённых директорий/)
    expect(lines[2]).toMatch(/^отказ \/work\/proj\/secret: Запрещено правилом проекта/)
    expect(hub.calls.map(call => call.arguments?.path)).toEqual(["/work/proj"])
    expect(recentCalls(500).filter(entry => entry.chatId === chatId).map(entry => entry.name)).toEqual(["fs__list_directory"])
  })
})

describe("X7: усилие по фазам", () => {
  const user = (content: string): ChatMessage => ({ role: "user", content })
  const call = (id: string, name: string): ChatMessage => ({ role: "assistant", content: "", toolCalls: [{ id, name, arguments: {} }] })
  const tool = (id: string): ChatMessage => ({ role: "tool", content: "ok", toolCallId: id })

  it("разведка — low; после записи в задаче — medium; план — medium", () => {
    const reads = [user("задача"), call("1", "grep_files"), tool("1"), call("2", "read_file_range"), tool("2")]
    expect(turnReasoningEffort(undefined, true, reads, false)).toBe("low")
    expect(turnReasoningEffort(undefined, true, [...reads, call("3", "apply_patch"), tool("3")], false)).toBe("medium")
    expect(turnReasoningEffort(undefined, true, reads, true)).toBe("medium")
    // Запись в ПРОШЛОЙ задаче фазу новой не задаёт.
    expect(turnReasoningEffort(undefined, true, [user("старая"), call("0", "fs__write_file"), tool("0"), ...reads], false)).toBe("low")
    // Запись через обёртку тоже правка.
    expect(turnReasoningEffort(undefined, true, [...reads, { role: "assistant", content: "", toolCalls: [{ id: "4", name: "call_tool", arguments: { name: "fs__edit_file", arguments: {} } }] }], false)).toBe("medium")
  })

  it("явный выбор пользователя не меняется; методика выключена — без параметра (как до 7.6b)", () => {
    const reads = [user("задача"), call("1", "grep_files"), tool("1")]
    expect(turnReasoningEffort("high", true, reads, false)).toBe("high")
    expect(turnReasoningEffort(undefined, true, reads, false)).toBe("low")
    expect(turnReasoningEffort(undefined, true, reads, true)).toBe("medium")
    expect(turnReasoningEffort(undefined, false, reads, false)).toBeUndefined()
  })
})

describe("X10: структурный поиск grep_files mode \"ast\"", () => {
  const matcher = (pattern: string): StructuralMatcher => {
    const compiled = compileStructuralPattern(pattern)
    if (typeof compiled === "string") throw new Error(compiled)
    return compiled
  }

  it("шаблон с метапеременными: $X — узел, $$$ — последовательность, повтор имени — тот же текст", () => {
    const source = ["const a = await fetch(url)", "const b = await fetch(url, { method: \"POST\" })", "fetcher(url)", "const c = x + x", "const d = x + y"].join("\n")
    expect(matcher("fetch($URL, $$$)").matchFile(source, "a.ts")).toEqual([1, 2])
    expect(matcher("fetch($URL)").matchFile(source, "a.ts")).toEqual([1])
    expect(matcher("$A + $A").matchFile(source, "a.ts")).toEqual([4])
    expect(matcher("export function $NAME($$$) { $$$ }").matchFile("export function run(a, b) {\n  return a\n}\nfunction local() {}", "a.ts")).toEqual([1])
  })

  it("другие языки и плохой шаблон — честный отказ", () => {
    expect(matcher("fetch($URL)").accepts("main.py")).toBe(false)
    expect(matcher("fetch($URL)").accepts("main.tsx")).toBe(true)
    expect(compileStructuralPattern("fetch(")).toMatch(/не разбирается/)
    expect(compileStructuralPattern("a(); b()")).toMatch(/одно выражение/)
  })

  it("grep_files: совпадения TS/JS со сводкой, файлы других языков пропущены с подсказкой regex", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "x10-"))
    fs.writeFileSync(path.join(dir, "a.ts"), "export async function load() {\n  return fetch(\"/api\", { cache: \"no-store\" })\n}\n")
    fs.writeFileSync(path.join(dir, "b.py"), "fetch('/api')\n")
    const text = await grepFiles({ path: dir, pattern: "fetch($URL, $$$)", context: 0 }, [], undefined, matcher("fetch($URL, $$$)"))
    expect(text).toMatch(/^Найдено совпадений \(структурный шаблон `fetch\(\$URL, \$\$\$\)` \(TS\/JS\)\): 1/)
    expect(text).toContain(`${path.join(dir, "a.ts")}:2`)
    expect(text).toContain("Пропущено файлов других языков: 1")
    expect(text).not.toContain("b.py:")
  })
})
