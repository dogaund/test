/** Restore durable Coding Agent continuations when the Node server starts. */
import type { Instrumentation } from "next"

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { agentSession } = await import("./lib/mcp-hub/agent/wiring")
    const { startRegistryUpdates } = await import("./lib/mcp-hub/delegate/models-registry")
    const { readProvidersConfig } = await import("./lib/mcp-hub/delegate/providers-config")
    const state = globalThis as typeof globalThis & { __mcpRegistryTimer?: ReturnType<typeof setInterval> }
    state.__mcpRegistryTimer ??= startRegistryUpdates(() => readProvidersConfig().providers.some(provider => (provider.capabilities.modelsDev ?? "auto") === "auto"))
    agentSession()
    guardUnhandledRejections()
  }
}

/**
 * Гарантия выживания процесса хаба при редких «осиротевших» отклонениях.
 *
 * Наблюдение ТЗ(13) H8-сверок: при обрыве клиентского соединения в момент
 * SSE-ответа изредка всплывает «Error: aborted (ECONNRESET)» — Next.js его
 * ловит и логирует, но это деталь реализации рамки, а не контракт: без
 * обработчика Node по умолчанию ГАШИЛ бы весь хаб. Ставим собственный
 * страхующий обработчик: тот же лог, плюс явная строка, что процесс
 * продолжается, плюс шум-гард (не чаще раза в минуту на источник).
 */
function guardUnhandledRejections(): void {
  const state = globalThis as typeof globalThis & { __mcpHubRejectionGuard?: boolean }
  if (state.__mcpHubRejectionGuard) return
  state.__mcpHubRejectionGuard = true
  const seen = new Map<string, number>()
  process.on("unhandledRejection", (reason: unknown) => {
    const key = reason instanceof Error
      ? `${reason.message}:${(reason.stack ?? "").split("\n")[1]?.trim() ?? ""}`
      : String(reason)
    const now = Date.now()
    const last = seen.get(key) ?? 0
    seen.set(key, now)
    if (now - last < 60_000) return
    if (seen.size > 100) seen.clear()
    console.warn(`[hub-guard] Перехвачено необработанное отклонение, процесс хаба продолжает работу: ${key.slice(0, 300)}`)
  })
}

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { getHubManager } = await import("./lib/mcp-hub/hub")
      const { errorDiagnostics, runtimeDiagnostics } = await import("./lib/mcp-hub/diagnostics")
      getHubManager().logger.error("api", `${request.method} ${context.routePath} (${context.routeType}) ${runtimeDiagnostics()}\n${errorDiagnostics(error)}`)
    } catch { /* A diagnostic handler must never fail the request again. */ }
  }
}
