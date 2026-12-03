/** Чистая логика этапа C: предполётная проверка, бюджет прогона, остановка матрицы. Без сети и файлов. */

export const WRITE_TOOL_RE = /(?:^|__)(?:write_file|edit_file|replace_content|apply_patch|replace_in_file|create_file)$/
export const SHORT_TURN_BUDGET = 80_000
export const LONG_TURN_BUDGET = 400_000
export const END_REASONS = ["final", "iteration-limit", "budget", "recovery-stuck", "loop-guard", "error", "timeout"]

/**
 * ТЗ-3 (C1, дефект D-04/bench): задачe нужна консоль, если её группа cmd ИЛИ
 * loop (промпт loop-1 прямо требует запускать node run-tests.mjs после каждой
 * правки), либо стоит явный флаг requiresBash, либо id начинается с cmd-/loop-.
 * Раньше условие task?.group === "cmd" пропускало loop-1: все 10 живых прогонов
 * цикла 6 прошли с выключенной консолью, а провал ошибочно списали на модель.
 */
export function taskNeedsBash(task) {
  return task?.group === "cmd" || task?.group === "loop" || task?.requiresBash === true || /^(?:cmd|loop)-/.test(String(task?.id ?? ""))
}

export function turnBudgetForTask(task) {
  return task.group === "short" || String(task.id).startsWith("short-") ? SHORT_TURN_BUDGET : LONG_TURN_BUDGET
}

/**
 * facts: {
 *   hubReachable, warnings: string[], model, models: string[]|null,
 *   servers: [{ name, status, enabled, toolNames: string[] }],
 *   roundtrip: { ok, error? } | null,
 *   projectMaxIterations, taskMaxIterations, unresolvedActions: number|null
 * }
 */
export function evaluatePreflight(facts) {
  const failures = []
  const fail = (code, message) => failures.push({ code, message })
  if (!facts.hubReachable) {
    fail("hub-unreachable", "Хаб не отвечает по MCP_BENCH_HUB_URL")
    return { ok: false, failures }
  }
  const missingFactory = (facts.warnings ?? []).find((w) => /mcp-servers\.json/.test(w))
  if (missingFactory) fail("no-factory-config", `Нет заводского mcp-servers.json: ${missingFactory}`)
  if (facts.models && !facts.models.includes(facts.model)) {
    fail("model-missing", `Модель ${facts.model} не найдена у провайдера (доступно: ${facts.models.slice(0, 8).join(", ") || "ничего"})`)
  }
  const fsServer = (facts.servers ?? []).find((s) => s.name === "filesystem")
  if (!fsServer) fail("no-filesystem", "Сервер filesystem не определён в конфигурации хаба")
  else {
    if (fsServer.enabled === false) fail("filesystem-disabled", "Сервер filesystem выключен")
    else if (fsServer.status !== "connected") fail("filesystem-not-connected", `Сервер filesystem не подключён (статус ${fsServer.status})`)
    if (!fsServer.toolNames.some((n) => WRITE_TOOL_RE.test(n))) fail("no-write-tool", "У filesystem нет пишущего инструмента (write_file/edit_file)")
  }
  if (!facts.roundtrip) fail("no-roundtrip", "Запись и чтение файла через хаб не проверены")
  else if (!facts.roundtrip.ok) fail("roundtrip-failed", `Запись/чтение в новой рабочей папке не прошли: ${facts.roundtrip.error ?? "неизвестная ошибка"}`)
  // ТЗ(13) H2 + ТЗ-3 (C1): консоль нужна задачам cmd И loop — проверяется
  // живым пробным вызовом run_command (см. collectFacts), а не только галочкой.
  if (facts.taskNeedsBash && facts.bashTool && !facts.bashTool.ok) {
    fail("bash-disabled", `Задаче нужен инструмент run_command, но консоль недоступна: ${facts.bashTool.error ?? "выключена в настройках хаба"}`)
  }
  // ТЗ-3 (C1): встроенный apply_patch обязан быть включён в SYSTEM.
  if (facts.applyPatch === false) fail("apply-patch-disabled", "Инструмент apply_patch выключен в настройках сервера SYSTEM")
  // ТЗ-3 (C1): число неразрешённых прерванных действий — число (0 на чистом
  // проекте), а не вечный null.
  if (facts.unresolvedActions) fail("unresolved-actions", `Есть неразрешённые прерванные действия: ${facts.unresolvedActions}`)
  if (facts.projectMaxIterations !== facts.taskMaxIterations) {
    fail("iteration-limit-mismatch", `Предел итераций проекта (${facts.projectMaxIterations}) не равен пределу задачи (${facts.taskMaxIterations})`)
  }
  return { ok: failures.length === 0, failures }
}

/**
 * Остановка матрицы: 2 провала подряд в Q (quality) или 3 подряд в любом режиме.
 * history — результаты в порядке выполнения: { mode, success }.
 */
export function shouldStopMatrix(history, limits = { quality: 2, any: 3 }) {
  const streak = (mode) => {
    let count = 0
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].mode !== mode) continue
      if (history[i].success) break
      count++
    }
    return count
  }
  const qualityStreak = streak("quality")
  if (qualityStreak >= limits.quality) return { stop: true, reason: `${qualityStreak} провала подряд в режиме quality` }
  for (const mode of new Set(history.map((r) => r.mode))) {
    const count = streak(mode)
    if (count >= limits.any) return { stop: true, reason: `${count} провала подряд в режиме ${mode}` }
  }
  return { stop: false, reason: null }
}

/** endReason из ответа хаба; без него — по признакам запуска. */
export function resolveEndReason({ reported, timedOut, failure, agentExit }) {
  if (reported && END_REASONS.includes(reported)) return reported
  if (timedOut) return "timeout"
  if (failure || agentExit) return "error"
  return "final"
}
