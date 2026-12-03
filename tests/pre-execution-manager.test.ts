/**
 * Д1 (P1): ошибки валидации ДО исполнения в manager.callTool / callFromEndpoint
 * обязаны быть PreExecutionError — тогда журнал действий снимает запись
 * (discardToolAction) и запись файлов не блокируется до конца хода.
 * Сценарий из G4: bash_command → «Некорректное имя инструмента» → uncertain →
 * recovery-цикл до budget. Менеджер создаётся без ensureInitialized: проверяемые
 * ветки срабатывают до обращения к серверам, никакие процессы не стартуют.
 */
import { afterEach, describe, expect, it } from "vitest"
import { McpHubManager } from "@/lib/mcp-hub/hub"
import { PreExecutionError, isPreExecutionError } from "@/lib/mcp-hub/pre-execution-error"

let manager: McpHubManager | null = null
afterEach(async () => {
  await manager?.dispose()
  manager = null
})

describe("Д1: manager отклоняет доисполнительные ошибки как PreExecutionError", () => {
  it("имя без «__» (bash_command из живого прогона G4)", async () => {
    manager = new McpHubManager()
    const err = await manager.callTool("bash_command", {}).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(PreExecutionError)
    expect(isPreExecutionError(err)).toBe(true)
    expect((err as Error).message).toContain('Некорректное имя инструмента: "bash_command"')
  })

  it("несуществующий сервер", async () => {
    manager = new McpHubManager()
    const err = await manager.callTool("ghost__tool", {}).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(PreExecutionError)
    expect((err as Error).message).toContain('Сервер "ghost" не найден')
  })

  it("тот же путь через callFromEndpoint (диспетчер host.runTool агента)", async () => {
    manager = new McpHubManager()
    const err = await manager.callFromEndpoint("bash_command", {}).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(PreExecutionError)
    expect((err as Error).message).toContain('Некорректное имя инструмента')
  })

  it("call_tool без имени — PreExecutionError (не закрывает запись)", async () => {
    manager = new McpHubManager()
    const err = await manager.callFromEndpoint("call_tool", { arguments: {} }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(PreExecutionError)
    expect((err as Error).message).toContain('требуется параметр "name"')
  })
})
