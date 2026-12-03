/**
 * Метрики источников (ТЗ п.1.3): `.mcp-hub/server-metrics.json`.
 *
 * Для stdio — замер памяти по дереву процессов (pidusage+pidtree) и startupMs;
 * для cli — время выполнения (avgRunMs/lastRunMs/runCount/failRunCount);
 * для http/sse — лейбл remote (чужая машина, память не меряется).
 */

import fs from "node:fs"
import path from "node:path"

import { getHubHome } from "../cache-dir"
import type { MemoryLabel, ServerMetricsEntry } from "../types"

function metricsFilePath(): string {
  return path.join(getHubHome(), "server-metrics.json")
}

/** Пороги лейблов (ТЗ п.2.4): light < 50 МБ, medium 50–300 МБ, heavy > 300 МБ. */
function memoryLabelForBytes(bytes: number): MemoryLabel {
  const mb = bytes / (1024 * 1024)
  if (mb < 50) return "light"
  if (mb <= 300) return "medium"
  return "heavy"
}

export function readServerMetrics(): Record<string, ServerMetricsEntry> {
  try {
    const raw = fs.readFileSync(metricsFilePath(), "utf-8")
    const parsed = JSON.parse(raw) as Record<string, ServerMetricsEntry>
    if (!parsed || typeof parsed !== "object") return {}
    return parsed
  } catch {
    return {}
  }
}

function persist(metrics: Record<string, ServerMetricsEntry>): void {
  try {
    fs.mkdirSync(getHubHome(), { recursive: true })
    fs.writeFileSync(metricsFilePath(), JSON.stringify(metrics, null, 2) + "\n", "utf-8")
  } catch {
    // Read-only FS — метрики не критичны, работаем без персиста.
  }
}

/** Read-modify-write одной записи. */
function updateServerMetrics(
  server: string,
  mutate: (entry: ServerMetricsEntry) => ServerMetricsEntry,
): ServerMetricsEntry {
  const all = readServerMetrics()
  const next = mutate(all[server] ?? { memoryLabel: "unknown" })
  all[server] = next
  persist(all)
  return next
}

/** Успешный замер памяти: memoryBytes = максимум сэмплов, сброс failCount. */
export function recordMemorySample(server: string, samples: number[], startupMs: number | null, toolCount: number): void {
  const bytes = Math.max(...samples)
  updateServerMetrics(server, (entry) => ({
    ...entry,
    memoryBytes: bytes,
    memoryLabel: memoryLabelForBytes(bytes),
    measuredAt: Date.now(),
    samples,
    ...(startupMs !== null ? { startupMs } : {}),
    toolCount,
    failCount: 0,
    lastError: undefined,
  }))
}

/** Сбой замера: failCount++, лейбл остаётся unknown, причина сохраняется (ТЗ п.2.4). */
export function recordMemoryFailure(server: string, error: string): void {
  updateServerMetrics(server, (entry) => ({
    ...entry,
    // Прошлый успешный замер не стираем: лейбл unknown только если замера не было вовсе.
    memoryLabel: entry.memoryBytes !== undefined ? entry.memoryLabel : "unknown",
    failCount: (entry.failCount ?? 0) + 1,
    lastError: error,
  }))
}

/** Метрика cli-вызова: скользящее среднее времени выполнения. */
export function recordCliRun(server: string, durationMs: number, ok: boolean): void {
  updateServerMetrics(server, (entry) => {
    const runCount = (entry.runCount ?? 0) + 1
    const prevAvg = entry.avgRunMs ?? durationMs
    return {
      ...entry,
      memoryLabel: entry.memoryLabel ?? "unknown",
      lastRunMs: durationMs,
      avgRunMs: Math.round(prevAvg + (durationMs - prevAvg) / Math.min(runCount, 20)),
      runCount,
      failRunCount: (entry.failRunCount ?? 0) + (ok ? 0 : 1),
    }
  })
}

/** Каскадная чистка при удалении сервера (ТЗ п.3.4). */
export function deleteServerMetrics(server: string): void {
  const all = readServerMetrics()
  if (all[server]) {
    delete all[server]
    persist(all)
  }
}

/** Перенос метрик при переименовании (ТЗ п.4.3). */
export function renameServerMetrics(oldName: string, newName: string): void {
  const all = readServerMetrics()
  if (all[oldName]) {
    all[newName] = all[oldName]
    delete all[oldName]
    persist(all)
  }
}
