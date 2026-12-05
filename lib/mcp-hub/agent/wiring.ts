/**
 * Связка Coding Agent с хабом: собирает AgentDeps из McpHubManager.
 *
 * Отдельный модуль, а не импорт менеджера из session.ts: движок сессии
 * тестируется на моках без поднятия менеджера (и его MCP-серверов), а циклу
 * импортов manager → agent → manager здесь неоткуда взяться.
 */

import { classifyToolDanger } from "@/lib/mcp-hub/danger-audit"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { readExperiment } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import { AgentSessionService, getAgentSession, type AgentDeps } from "./session"

function buildDeps(): AgentDeps {
  const manager = getHubManager()
  return {
    host: manager.getDelegateHost(),
    summaryWindow:()=>manager.getDelegateService().summaryContextWindow(),
    // Q и E получают один и тот же набор: выдача инструментов не зависит от
    // режима экономии. ARCH7 §4.2 (этап 7.6): ядро инструментов — постоянная и
    // условная часть, дубли скрыты по TOOL_OVERLAPS, отложенные (lazy-tools,
    // порог lazy-threshold) — за search_tools; в системный промпт уходит каталог
    // отложенных групп (см. buildMessages/toolCatalog).
    listTools: (_compactSchemas, servers) => manager.getAgentTools(servers),
    // ТЗ V39-03: доступность инструментов по состоянию исполнения (без lazy).
    executionTools: (servers) => manager.getExposedTools(false, true, false, servers),
    toolCatalog: (servers?: string[]) =>
      readExperiment("lazy-tools") || readExperiment("lazy-code-index") ? manager.getAgentToolCatalog(servers) : null,
    // Манипуляционная проверка X2/X18: сработала ли отсрочка схем (method-activation).
    toolDeferrals: (servers?: string[]) => manager.agentToolDeferrals(servers),
    acquire: (role, neededPromptTokens, forcedModel, opts) =>
      manager.getDelegateService().acquireAgentEndpoint(role, neededPromptTokens, forcedModel, opts),
    previewModel: (role, forcedModel) => manager.getDelegateService().previewAgentModel(role, forcedModel),
    modelVision: (role, forcedModel) => manager.getDelegateService().agentModelVision(role, forcedModel),
    markToolsUnsupported: (providerId, model) => manager.getDelegateService().noteToolsUnsupported(providerId, model),
    explainAcquire: (role, neededPromptTokens, forcedModel, opts) =>
      manager.getDelegateService().explainAgentAcquire(role, neededPromptTokens, forcedModel, opts),
    poolsEnabled: () => manager.getDelegateService().hasEnabledPool(),
    // c14 (аудит c13, V4-1): экономика пула воркеров для адаптивного бюджета
    // прямых чтений ROUTER (ρ = цена роутера / цена воркера).
    workerEconomics: () => manager.getDelegateService().workerPoolEconomics(),
    poolDisabledMessage: (role) => manager.getDelegateService().agentPoolDisabledMessage(role),
    // Предел итераций хода из настроек хаба (плитка «Настройки»). Приоритет
    // с проектной настройкой maxIterations разрешается в движке.
    hubMaxIterations: () => manager.settings().agentMaxIterations,
    // Вызов «в границах»: пути и адреса из аргументов укладываются в
    // разрешённые директории/сайты хаба. Exec-инструменты не пропускаем
    // никогда: их аргументы guard'ы не разбирают (команда сама решает,
    // куда писать), значит «в границах» для них проверить невозможно.
    withinBoundaries: (toolName, args, description) => {
      if (classifyToolDanger(toolName, description)?.label === "исполнение кода") return false
      // Синглтон хаба переживает HMR через globalThis: после горячей замены
      // кода в памяти может остаться экземпляр БЕЗ нового метода — тогда
      // безопасный откат к прежнему поведению (спросить подтверждение),
      // а не падение хода с «is not a function».
      if (typeof manager.callWithinBoundaries !== "function") return false
      return manager.callWithinBoundaries(args)
    },
  }
}

/** Синглтон движка агента, готовый к использованию из API-роутов. */
export function agentSession(): AgentSessionService {
  return getAgentSession(buildDeps)
}
