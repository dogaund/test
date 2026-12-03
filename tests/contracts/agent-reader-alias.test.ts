/**
 * ARCH7 §4.2, §2.6, §2.3 (этап 7.6b): «fs__read_text_file, fs__read_file → алиас
 * на read_file_range» — для агента (чат, воркер) единый читатель, для внешнего
 * клиента прежнее исполнение filesystem-сервером.
 *
 * Контракт на трёх профилях одного ToolCallPipeline над фейковым портом хаба:
 *  - чат и воркер: вызов старого имени (прямо и через call_tool) исполняет
 *    read_file_range с перенесёнными аргументами (head → offset/limit, tail);
 *  - внешний клиент: исполняет сервер, формат ответа прежний;
 *  - правила deny/ask/allow действуют по ОБОИМ именам и по исходным аргументам
 *    (монотонность запрета, §2.6); «разрешить» по новому имени не снимает ask по старому;
 *  - журнал вызовов — логический вызов (имя и аргументы как у внешнего клиента),
 *    исполнитель — executedAs;
 *  - перенос не делается, если исходный инструмент выключен в хабе или снята
 *    галочка SYSTEM у read_file_range (поведение как до этапа).
 */
import { describe, expect, it } from "vitest"
import { ToolCallPipeline } from "@/lib/mcp-hub/pipeline/pipeline"
import { recentCalls } from "@/lib/mcp-hub/pipeline/call-journal"
import { browserPanelContext } from "@/lib/mcp-hub/agent/browser-panel-context"
import type { PermissionRules } from "@/lib/mcp-hub/pipeline/permissions"
import { readerAliasArguments } from "@/lib/mcp-hub/pipeline/aliases"
import { agentReaderAlias } from "@/lib/mcp-hub/defaults/core-tools"
import { fakeHubPort, textOf } from "../helpers/fake-hub-port"

const DIR = "/work/proj"

type Driver = "chat" | "worker" | "external"

function runAs<T>(driver: Driver, chatId: string, permissions: PermissionRules | undefined, fn: () => Promise<T>): Promise<T> {
  if (driver === "external") return fn()
  const store = driver === "chat"
    ? { chatId, caller: "agent" as const, projectDir: DIR, ...(permissions ? { permissions } : {}) }
    : { chatId, caller: "worker" as const, dedupScope: `task-${chatId}`, projectDir: DIR, ...(permissions ? { permissions } : {}) }
  return browserPanelContext.run(store, fn)
}

describe("алиас читателя: реестр и перенос аргументов", () => {
  it("fs__read_text_file и fs__read_file (в том числе полное имя сервера) → read_file_range", () => {
    expect(agentReaderAlias("fs", "read_text_file")).toBe("read_file_range")
    expect(agentReaderAlias("filesystem", "read_file")).toBe("read_file_range")
    expect(agentReaderAlias("fs", "read_multiple_files")).toBeUndefined()
    expect(agentReaderAlias("git", "read_text_file")).toBeUndefined()
  })

  it("head → offset 1 + limit, tail → tail, синонимы пути; без пути и с head+tail — без переноса", () => {
    expect(readerAliasArguments({ path: "a.ts" })).toEqual({ path: "a.ts" })
    expect(readerAliasArguments({ path: "a.ts", head: 20 })).toEqual({ path: "a.ts", offset: 1, limit: 20 })
    expect(readerAliasArguments({ path: "a.ts", tail: 5 })).toEqual({ path: "a.ts", tail: 5 })
    expect(readerAliasArguments({ file_path: "b.ts" })).toEqual({ path: "b.ts" })
    expect(readerAliasArguments({})).toBeNull()
    expect(readerAliasArguments({ path: "a.ts", head: 1, tail: 1 })).toBeNull()
  })
})

describe.each<Driver>(["chat", "worker"])("агент (%s): единый читатель", (driver: Driver) => {
  it("прямой вызов и call_tool исполняет read_file_range; журнал — логический вызов", async () => {
    const hub = fakeHubPort()
    const pipeline = new ToolCallPipeline(hub.port)
    const chatId = `reader-${driver}-${Date.now()}`
    await runAs(driver, chatId, undefined, () => pipeline.run({ name: "fs__read_text_file", args: { path: `${DIR}/a.ts`, head: 10 }, external: false, entry: "endpoint" }))
    await runAs(driver, chatId, undefined, () => pipeline.run({ name: "call_tool", args: { name: "fs__read_file", arguments: { path: `${DIR}/b.ts` } }, external: false, entry: "endpoint" }))
    expect(hub.calls).toEqual([])
    expect(hub.native).toEqual([
      { name: "read_file_range", args: { path: `${DIR}/a.ts`, offset: 1, limit: 10 } },
      { name: "read_file_range", args: { path: `${DIR}/b.ts` } },
    ])
    const journal = recentCalls(500).filter(entry => entry.chatId === chatId)
    expect(journal.map(entry => [entry.name, entry.executedAs, entry.outcome])).toEqual([
      ["fs__read_text_file", "read_file_range", "ok"],
      ["fs__read_file", "read_file_range", "ok"],
    ])
  })

  it("deny на прежнее имя с шаблоном по исходному пути — отказ (монотонность §2.6)", async () => {
    const hub = fakeHubPort()
    const pipeline = new ToolCallPipeline(hub.port)
    const rules: PermissionRules = { deny: ["fs__read_text_file(*.env)"] }
    await expect(runAs(driver, `deny-old-${driver}`, rules, () => pipeline.run({ name: "fs__read_text_file", args: { path: ".env" }, external: false, entry: "endpoint" }))).rejects.toThrow(/fs__read_text_file\(\*\.env\)/)
    expect(hub.native).toEqual([])
  })

  it("deny голым именем read_file_range закрывает и вызов прежнего имени", async () => {
    const hub = fakeHubPort()
    const pipeline = new ToolCallPipeline(hub.port)
    await expect(runAs(driver, `deny-new-${driver}`, { deny: ["read_file_range"] }, () => pipeline.run({ name: "fs__read_text_file", args: { path: `${DIR}/a.ts` }, external: false, entry: "endpoint" }))).rejects.toThrow(/read_file_range/)
    expect(hub.native).toEqual([])
    expect(hub.calls).toEqual([])
  })

  it("выключенный в хабе fs__read_text_file не переносится: отказ как до этапа", async () => {
    const hub = fakeHubPort()
    hub.port.isToolEnabled = (server, tool) => !(server === "fs" && tool === "read_text_file")
    const pipeline = new ToolCallPipeline(hub.port)
    await expect(runAs(driver, `disabled-${driver}`, undefined, () => pipeline.run({ name: "fs__read_text_file", args: { path: `${DIR}/a.ts` }, external: false, entry: "endpoint" }))).rejects.toThrow(/выключен в настройках хаба/)
    expect(hub.native).toEqual([])
  })

  it("снятая галочка SYSTEM у read_file_range — исполняет сервер, как до этапа", async () => {
    const hub = fakeHubPort()
    hub.port.isToolEnabled = (server, tool) => !(server === "SYSTEM" && tool === "read_file_range")
    const pipeline = new ToolCallPipeline(hub.port)
    await runAs(driver, `system-off-${driver}`, undefined, () => pipeline.run({ name: "fs__read_text_file", args: { path: `${DIR}/a.ts` }, external: false, entry: "endpoint" }))
    expect(hub.native).toEqual([])
    expect(hub.calls.map(call => call.name)).toEqual(["read_text_file"])
  })
})

describe("правила по обоим именам: ask по прежнему имени не снимается allow по новому", () => {
  it("воркер (dontAsk): ask fs__read_text_file + allow read_file_range → отказ с подсказкой", async () => {
    const hub = fakeHubPort()
    const pipeline = new ToolCallPipeline(hub.port)
    const rules: PermissionRules = { ask: ["fs__read_text_file"], allow: ["read_file_range"] }
    await expect(runAs("worker", "ask-worker", rules, () => pipeline.run({ name: "fs__read_text_file", args: { path: `${DIR}/a.ts` }, external: false, entry: "endpoint" }))).rejects.toThrow(/dontAsk/)
    expect(hub.native).toEqual([])
  })
})

describe("внешний клиент: прежнее исполнение и формат ответа", () => {
  it("fs__read_text_file исполняет filesystem-сервер; журнал без executedAs", async () => {
    const hub = fakeHubPort()
    const pipeline = new ToolCallPipeline(hub.port)
    const before = recentCalls(500).length
    const result = await runAs("external", "ext", undefined, () => pipeline.run({ name: "fs__read_text_file", args: { path: `${DIR}/a.ts` }, external: true, entry: "endpoint" }))
    expect(hub.native).toEqual([])
    expect(hub.calls.map(call => [call.name, call.arguments])).toEqual([["read_text_file", { path: `${DIR}/a.ts` }]])
    expect(textOf(result)).toContain(`"path":"${DIR}/a.ts"`)
    const entry = recentCalls(500).slice(before).find(item => item.name === "fs__read_text_file")
    expect(entry?.consumer).toBe("external")
    expect(entry?.executedAs).toBeUndefined()
  })
})
