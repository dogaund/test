/** A stop is complete only after the server acknowledges it. Retries are safe:
 * the endpoint is idempotent, including when a turn has already finished. */
export async function requestChatStop(chatId: string, requestId: string | null): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`/api/agent/chats/${chatId}/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId }),
        signal: AbortSignal.timeout(5000),
      })
      if (response.ok) return
      const body = await response.json().catch(() => ({}))
      const error = new Error(typeof body.error === "string" ? body.error : `ошибка ${response.status}`)
      if (response.status < 500) throw Object.assign(error, { permanent: true })
      lastError = error
    } catch (error) {
      if (error && typeof error === "object" && "permanent" in error) throw error
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Сервер не подтвердил остановку")
}
