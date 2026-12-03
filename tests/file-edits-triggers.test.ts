/**
 * Покрытие ДЕ25 — пункты 5 и 6 чек-листа: интеграция триггеров отката и откат
 * по команде, через публичный API DelegateService.
 *
 * Стенд как в e2e.test.ts: setupHarness + FakeLLMServer. Снапшот-методы хоста
 * (они опциональны в DelegateHost) навешиваются на FakeHost поверх реального
 * SnapshotStore, а «файлы» живут во временном каталоге — так проверяется вся
 * цепочка «write-вызов → baseline → дифф → откат», а не мок отката.
 */
import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"
import { textResult } from "./helpers/fake-host"
import { detectWriteTarget } from "@/lib/mcp-hub/delegate/file-edits"
import { SnapshotStore } from "@/lib/mcp-hub/delegate/snapshot-store"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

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

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error("waitFor: timeout")
}

/**
 * Навешивает на FakeHost снапшот-методы и инструмент записи файла.
 *
 * `remotePrefix` эмулирует путь, который хаб не может резолвить в локальный файл
 * (удалённый MCP-сервер): для него baseline снимается с `local: false`.
 */
function wireFileTools(h: Harness): { workDir: string; store: SnapshotStore; abs: (p: string) => string } {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "de25-trig-"))
  cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }))
  const store = new SnapshotStore()

  // Резолв «как в manager.ts»: относительный путь — локальный файл в workDir,
  // всё под /remote/ — нелокальный путь без доступа к байтам.
  const resolve = (p: string): string | null => (p.startsWith("/remote/") ? null : path.join(workDir, p))

  const host = h.host as typeof h.host & {
    captureBaseline?: unknown
    restoreBaseline?: unknown
    currentDiff?: unknown
  }
  host.captureBaseline = (taskId: string, toolName: string, args: Record<string, unknown>) => {
    const target = detectWriteTarget(toolName, args)
    if (!target) return null
    return store.capture(taskId, target.path, resolve(target.path))
  }
  host.restoreBaseline = (taskId: string, p: string) => store.restore(taskId, p, resolve(p))
  host.currentDiff = (taskId: string, p: string) => store.diffAgainstBaseline(taskId, p, resolve(p))

  h.host.addTool("fs__write_file", {
    handler: (args) => {
      const p = String(args.path ?? "")
      const content = String(args.content ?? "")
      if (p.startsWith("/remote/")) return textResult("записано на удалённой ФС")
      const target = path.join(workDir, p)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content, "utf8")
      return textResult("записано")
    },
  })

  return { workDir, store, abs: (p: string) => path.join(workDir, p) }
}

// ---------------------------------------------------------------------------
// 5. Интеграция триггеров
// ---------------------------------------------------------------------------

describe("ДЕ25 §5 — триггеры отката", () => {
  it("успех → отката НЕТ, в ответе fileEdits с диффом и подсказка rollback", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__write_file", args: { path: "a.txt", content: "новое\n" } }] },
      { kind: "text", text: finalReport("файл записан", [{ id: "w", note: "готово" }]) },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    const { abs } = wireFileTools(h)
    fs.writeFileSync(abs("a.txt"), "старое\n", "utf8")

    const res = await h.service.callDelegate({
      task: "перепиши a.txt",
      tools: ["fs__write_file"],
      steps: [{ id: "w", description: "файл записан" }],
    })

    expect(res.status).toBe("done")
    // Правка на месте — успех ничего не откатывает.
    expect(fs.readFileSync(abs("a.txt"), "utf8")).toBe("новое\n")
    expect(res.fileEdits).toHaveLength(1)
    expect(res.fileEdits?.[0].path).toBe("a.txt")
    expect(res.fileEdits?.[0].status).toBe("applied")
    expect(res.fileEdits?.[0].hunks).toEqual([{ kind: "replace", line: 1, before: "старое", after: "новое" }])
    // Подсказка «как откатить» приложена к успешному ответу.
    expect(res.rollback?.tool).toBe("rollback_edits")
    expect(res.rollback?.rest).toContain("/rollback")
  })

  it("report === null → АВТО-откат: файл вернулся к baseline, статус rolled_back", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__write_file", args: { path: "a.txt", content: "испорчено\n" } }] },
      // Не JSON — отчёт не распознан, это единственный авто-триггер отката.
      { kind: "text", text: "я всё сделал, честно" },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    const { abs } = wireFileTools(h)
    fs.writeFileSync(abs("a.txt"), "исходное\n", "utf8")

    const res = await h.service.callDelegate({
      task: "перепиши a.txt",
      tools: ["fs__write_file"],
      steps: [{ id: "w", description: "файл записан" }],
      budget: { maxRetries: 0 },
    })

    expect(res.status).not.toBe("done")
    // Ключевая проверка ДЕ25: правка отменена, файл как до задачи.
    expect(fs.readFileSync(abs("a.txt"), "utf8")).toBe("исходное\n")
    expect(res.fileEdits?.[0].status).toBe("rolled_back")
  })

  it("АВТО-откат удаляет файл, которого до задачи не было", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__write_file", args: { path: "new.txt", content: "создано\n" } }] },
      { kind: "text", text: "готово без JSON" },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    const { abs } = wireFileTools(h)

    await h.service.callDelegate({
      task: "создай new.txt",
      tools: ["fs__write_file"],
      steps: [{ id: "w", description: "файл создан" }],
      budget: { maxRetries: 0 },
    })

    expect(fs.existsSync(abs("new.txt"))).toBe(false)
  })

  it("провал верификации → отката НЕТ, правки видны в отчёте", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__write_file", args: { path: "a.txt", content: "новое\n" } }] },
      // Отчёт РАСПОЗНАН, но шаг провален: правки сохраняем — заказчик видит,
      // что именно сделано, и решает сам.
      { kind: "text", text: finalReport("шаг не выполнен", [{ id: "w", status: "failed", note: "не смог" }]) },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    const { abs } = wireFileTools(h)
    fs.writeFileSync(abs("a.txt"), "старое\n", "utf8")

    const res = await h.service.callDelegate({
      task: "перепиши a.txt",
      tools: ["fs__write_file"],
      steps: [{ id: "w", description: "файл записан" }],
      budget: { maxRetries: 0 },
    })

    // Правка НЕ откачена — отчёт есть, авто-триггер не сработал.
    expect(fs.readFileSync(abs("a.txt"), "utf8")).toBe("новое\n")
    expect(res.fileEdits?.[0].status).toBe("applied")
  })

  it("удалённый путь → правка журналится, откат честно unavailable", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__write_file", args: { path: "/remote/x.txt", content: "туда\n" } }] },
      { kind: "text", text: finalReport("записал на удалённой ФС", [{ id: "w", note: "ок" }]) },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    wireFileTools(h)

    const res = await h.service.callDelegate({
      task: "запиши на удалённую ФС",
      tools: ["fs__write_file"],
      steps: [{ id: "w", description: "записано" }],
    })

    expect(res.status).toBe("done")
    expect(res.fileEdits).toHaveLength(1)
    expect(res.fileEdits?.[0].path).toBe("/remote/x.txt")
    expect(res.fileEdits?.[0].status).toBe("rollback_unavailable")
    // Раз откатывать нечего — подсказку про откат не навязываем.
    expect(res.rollback).toBeUndefined()
  })

  it("правки без write-вызовов не создают секцию fileEdits", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("ничего не менял", [{ id: "w", note: "ок" }]) })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    wireFileTools(h)

    const res = await h.service.callDelegate({
      task: "просто ответь",
      tools: ["fs__write_file"],
      steps: [{ id: "w", description: "ответ дан" }],
    })

    expect(res.status).toBe("done")
    expect(res.fileEdits).toBeUndefined()
    expect(res.rollback).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// 6. Откат по команде
// ---------------------------------------------------------------------------

describe("ДЕ25 §6 — откат по команде", () => {
  /** Прогон с успешной правкой; возвращает id задачи и пути. */
  async function runSuccessfulEdit() {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__write_file", args: { path: "a.txt", content: "новое\n" } }] },
      { kind: "text", text: finalReport("файл записан", [{ id: "w", note: "готово" }]) },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    const wired = wireFileTools(h)
    fs.writeFileSync(wired.abs("a.txt"), "старое\n", "utf8")

    const res = await h.service.callDelegate({
      task: "перепиши a.txt",
      tools: ["fs__write_file"],
      steps: [{ id: "w", description: "файл записан" }],
    })
    expect(res.status).toBe("done")
    return { h, ...wired, taskId: res.task_id }
  }

  it("после успеха откат по команде реально возвращает файл к baseline", async () => {
    const { h, abs, taskId } = await runSuccessfulEdit()
    expect(fs.readFileSync(abs("a.txt"), "utf8")).toBe("новое\n")

    const outcome = h.service.rollbackTask(taskId)

    expect(outcome).not.toBeNull()
    expect(outcome?.restored).toBe(1)
    expect(outcome?.files).toEqual([{ path: "a.txt", result: "restored" }])
    expect(fs.readFileSync(abs("a.txt"), "utf8")).toBe("старое\n")
  })

  it("повторный откат идемпотентен и не затирает ручные правки после отката", async () => {
    const { h, abs, taskId } = await runSuccessfulEdit()

    expect(h.service.rollbackTask(taskId)?.restored).toBe(1)
    // Оператор поправил файл руками ПОСЛЕ отката.
    fs.writeFileSync(abs("a.txt"), "правка человека\n", "utf8")

    const again = h.service.rollbackTask(taskId)
    expect(again?.alreadyRolledBack).toBe(true)
    expect(again?.restored).toBe(0)
    // Ручная правка выжила — второй откат не перезаписал файл baseline'ом.
    expect(fs.readFileSync(abs("a.txt"), "utf8")).toBe("правка человека\n")
  })

  it("неизвестная задача → null (для REST это 404)", async () => {
    const s = await server()
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    expect(h.service.rollbackTask("нет-такой-задачи")).toBeNull()
  })

  it("задача без правок → откат сообщает, что откатывать нечего", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("ничего не менял", [{ id: "w", note: "ок" }]) })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    wireFileTools(h)

    const res = await h.service.callDelegate({
      task: "просто ответь",
      tools: ["fs__write_file"],
      steps: [{ id: "w", description: "ответ дан" }],
    })

    const outcome = h.service.rollbackTask(res.task_id)
    expect(outcome?.restored).toBe(0)
    expect(outcome?.files).toEqual([])
    expect(outcome?.note).toBeTruthy()
  })

  it("журнал правок переживает рестарт хаба, откат доступен после него", async () => {
    const { h, abs, taskId } = await runSuccessfulEdit()

    const service = h.restart()
    await service.callDelegate({ task: "wake", async: true }).catch(() => {})
    await waitFor(() => service.getTaskStatus(taskId) !== null)

    // После рестарта задача читается из пула вместе с журналом правок.
    const outcome = service.rollbackTask(taskId)
    expect(outcome?.restored).toBe(1)
    expect(fs.readFileSync(abs("a.txt"), "utf8")).toBe("старое\n")
  })
})
