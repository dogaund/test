import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { setupHarness, providerRaw, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"


const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  for (const c of cleanups.splice(0)) c()
  for (const s of servers.splice(0)) await s.stop()
})

function harness(seed: ProviderOpts[] = []): Harness {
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

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

describe("Персистентность .mcp-hub-cache/ (§F)", () => {
  it("F.3: завершённая задача переживает рестарт, running → failed: hub_restarted", async () => {
    const srv = await server()
    srv.enqueue({ kind: "text", text: '{"summary":"готово","steps":[]}' })
    const done = new FakeLLMServer()
    await done.start()
    servers.push(done)
    const h = harness([{ id: "p", baseUrl: srv.baseUrl }])

    // Завершённая задача.
    const finished = await h.service.callDelegate({ task: "t1" })
    expect(finished.status).toBe("done")

    // Зависшая (running) задача на отдельном провайдере.
    const hang = new FakeLLMServer()
    await hang.start()
    hang.enqueue({ kind: "hang" })
    servers.push(hang)
    h.service.upsertProvider(providerRaw({ id: "slow", baseUrl: hang.baseUrl }))
    const running = await h.service.callDelegate({ task: "t2", provider: "slow", async: true })
    await waitFor(() => h.service.getTask(running.task_id)?.status === "running")

    // Рестарт хаба.
    const svc2 = h.restart()
    await svc2.callDelegate({ task: "wake", async: true }).catch(() => {}) // триггерим ensureLoaded
    await waitFor(() => svc2.getTaskStatus(finished.task_id) !== null)

    expect(svc2.getTaskStatus(finished.task_id)?.status).toBe("done")
    const restarted = svc2.getTaskStatus(running.task_id)
    expect(restarted?.status).toBe("failed")
    expect(restarted?.reason).toBe("hub_restarted")
  })

  it("Д14: рестарт БЕЗ делегирований не затирает сохранённые задачи (dispose → flushSync)", async () => {
    const srv = await server()
    srv.enqueue({ kind: "text", text: '{"summary":"готово","steps":[]}' })
    const h = harness([{ id: "p", baseUrl: srv.baseUrl }])

    const finished = await h.service.callDelegate({ task: "сохрани меня" })
    expect(finished.status).toBe("done")

    // Рестарт №1: задача на диске есть, флаш прошёл.
    const svc2 = h.restart()
    // ВАЖНО: во втором процессе НИ ОДНОГО делегирования не делаем — ровно так
    // ведёт себя dev-сервер/HMR, когда пользователь просто открыл дашборд.
    // Рестарт №2 вызывает dispose() → flushSync(): раньше он писал на диск
    // ПУСТОЙ пул (ensureLoaded не вызывался), безвозвратно теряя историю (§9).
    const svc3 = h.restart()
    void svc2

    // Чтение через публичный путь UI/task_status обязано поднять пул с диска.
    await svc3.ensureTasksLoaded()
    const survived = svc3.getTaskStatus(finished.task_id)
    expect(survived).not.toBeNull()
    expect(survived?.status).toBe("done")
    expect(svc3.listTasks().some((t) => t.id === finished.task_id)).toBe(true)
  })

  it("Д14: чтение задачи не требует предварительного делегирования (UI/task_status)", async () => {
    const srv = await server()
    srv.enqueue({ kind: "text", text: '{"summary":"я в файле","steps":[]}' })
    const h = harness([{ id: "p", baseUrl: srv.baseUrl }])
    const finished = await h.service.callDelegate({ task: "t" })

    const svc2 = h.restart()
    // Никакого callDelegate («wake») — только то, что делает роут UI.
    await svc2.ensureTasksLoaded()
    expect(svc2.getTask(finished.task_id)?.summary).toBe("я в файле")
    // Повторный вызов идемпотентен и не сбрасывает уже поднятый пул.
    await svc2.ensureTasksLoaded()
    expect(svc2.listTasks().length).toBe(1)
  })

  it("F.2/F.3: миграция — старый файл (~/.mcp-hub/delegate-tasks.json) подхватывается один раз", async () => {
    // Legacy-каталог с задачей в старом расположении (через MCP_HUB_HOME).
    const legacyHome = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-hub-legacy-"))
    const prevHome = process.env.MCP_HUB_HOME
    process.env.MCP_HUB_HOME = legacyHome
    cleanups.push(() => {
      if (prevHome === undefined) delete process.env.MCP_HUB_HOME
      else process.env.MCP_HUB_HOME = prevHome
      fs.rmSync(legacyHome, { recursive: true, force: true })
    })
    const legacyTask = {
      id: "dt_legacy01",
      status: "done",
      request: { task: "старая задача" },
      provider: "old-p",
      model: null,
      keyId: null,
      createdAt: Date.now() - 1000,
      startedAt: Date.now() - 900,
      finishedAt: Date.now() - 800,
      attempt: 0,
      iterations: 1,
      workerTokensIn: 10,
      workerTokensOut: 5,
      free: false,
      steps: [],
      summary: "из legacy",
      artifacts: {},
      visionDowngraded: false,
      log: [],
      toolResultChars: 0,
      sync: true,
    }
    fs.writeFileSync(path.join(legacyHome, "delegate-tasks.json"), JSON.stringify({ tasks: [legacyTask] }), "utf8")

    const h = harness()
    // Триггерим ensureLoaded (нового файла нет → миграция из legacy).
    await h.service.callDelegate({ task: "wake", async: true }).catch(() => {})
    await waitFor(() => h.service.getTaskStatus("dt_legacy01") !== null)
    const migrated = h.service.getTaskStatus("dt_legacy01")
    expect(migrated?.status).toBe("done")
    expect(migrated?.summary).toBe("из legacy")

    // Миграция записала новый файл; legacy не удалён (безопасность).
    const newFile = path.join(h.cacheDir, "delegate-tasks.json")
    const svc2 = h.restart() // flushSync гарантирует запись
    expect(fs.existsSync(newFile)).toBe(true)
    expect(fs.existsSync(path.join(legacyHome, "delegate-tasks.json"))).toBe(true)

    // «Один раз»: подменяем legacy-задачу — при повторной загрузке читается НОВЫЙ файл, не legacy.
    fs.writeFileSync(
      path.join(legacyHome, "delegate-tasks.json"),
      JSON.stringify({ tasks: [{ ...legacyTask, summary: "перезаписано в legacy" }] }),
      "utf8",
    )
    await svc2.callDelegate({ task: "wake2", async: true }).catch(() => {})
    await waitFor(() => svc2.getTaskStatus("dt_legacy01") !== null)
    expect(svc2.getTaskStatus("dt_legacy01")?.summary).toBe("из legacy")
  })

  it("F.2/F.3: реальная задача пишется в .mcp-hub-cache/ и читается после рестарта", async () => {
    const srv = await server()
    srv.enqueue({ kind: "text", text: '{"summary":"персист","steps":[]}' })
    const h = harness([{ id: "p", baseUrl: srv.baseUrl }])

    const res = await h.service.callDelegate({ task: "t1" })
    expect(res.status).toBe("done")

    // Файл появился в резолвнутом cache-dir (.mcp-hub-cache/ через env-override).
    const file = path.join(h.cacheDir, "delegate-tasks.json")
    // dispose() в restart() синхронно флашит пул (§F.3).
    const svc2 = h.restart()
    expect(fs.existsSync(file)).toBe(true)

    await svc2.callDelegate({ task: "wake", async: true }).catch(() => {})
    await waitFor(() => svc2.getTaskStatus(res.task_id) !== null)
    const reloaded = svc2.getTaskStatus(res.task_id)
    expect(reloaded?.status).toBe("done")
    expect(reloaded?.summary).toBe("персист")
  })
})
