import os from "node:os"

/** Bounded diagnostic metadata: never include request headers, bodies or query values. */
export function runtimeDiagnostics(): string {
  try {
    const mem = process.memoryUsage()
    return `pid=${process.pid} uptime=${Math.round(process.uptime())}s rss=${Math.round(mem.rss / 1048576)}MB heap=${Math.round(mem.heapUsed / 1048576)}/${Math.round(mem.heapTotal / 1048576)}MB external=${Math.round(mem.external / 1048576)}MB free=${Math.round(os.freemem() / 1048576)}MB`
  } catch (error) { return `memory-metrics-unavailable=${String(error)}` }
}

export function errorDiagnostics(error: unknown): string {
  const parts: string[] = []
  let current = error
  for (let i = 0; i < 4 && current != null; i++) {
    if (current instanceof Error) {
      parts.push(`cause[${i}]=${current.stack ?? `${current.name}: ${current.message}`}`)
      current = current.cause
    } else { parts.push(`cause[${i}]=${String(current)}`); break }
  }
  return parts.join("\n").slice(0, 24000)
}
