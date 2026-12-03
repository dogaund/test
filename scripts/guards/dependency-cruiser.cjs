/**
 * ARCH7 §5.1 (этап 7.0): правила dependency-cruiser для lib/**.
 *
 * Запуск — `pnpm depcruise` (scripts/guards/depcruise.mjs), входит в `pnpm guard`.
 * Обёртка сверяет результат с baseline циклов
 * scripts/guards/baselines/import-cycles.json — тем же, что у гарда R25,
 * поэтому список известных циклов один на оба инструмента.
 *
 * Граф — только рёбра, которые остаются после компиляции
 * (tsPreCompilationDeps: false, verbatimModuleSyntax в tsconfig): `import type`
 * и `export type` в граф не попадают. Ленивые `import()` в граф попадают, но
 * циклы через них не считаются (viaOnly ниже; обёртка дополнительно исключает
 * их из своего подсчёта компонент).
 *
 * Слои: protocol ← defaults ← config ← (hub, agent, delegate, code-index).
 */
/** @type {import("dependency-cruiser").IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment:
        "Цикл импортов: при чтении значения на верхнем уровне модуля даёт TDZ. Известные циклы — " +
        "scripts/guards/baselines/import-cycles.json (обёртка пропускает только их рёбра).",
      from: { path: "^lib/" },
      to: { circular: true, viaOnly: { dependencyTypesNot: ["dynamic-import"] } },
    },
    {
      name: "protocol-is-leaf",
      severity: "error",
      comment: "lib/mcp-hub/protocol/ — нижний слой: не импортирует ничего (импорты только типов проверяет гард R25).",
      from: { path: "^lib/mcp-hub/protocol/" },
      to: { pathNot: "^lib/mcp-hub/protocol/" },
    },
    {
      name: "defaults-only-protocol",
      severity: "error",
      comment: "lib/mcp-hub/defaults/ импортирует из проекта только protocol/ и defaults/.",
      from: { path: "^lib/mcp-hub/defaults/" },
      to: { path: "^lib/", pathNot: "^lib/mcp-hub/(?:defaults|protocol)/" },
    },
    {
      name: "config-below-agent",
      severity: "error",
      comment: "config.ts — слой ниже agent/, delegate/, code-index/: его замыкание импортов их не достигает.",
      from: { path: "^lib/mcp-hub/config\\.ts$" },
      to: { path: "^lib/mcp-hub/(?:agent|delegate|code-index)/", reachable: true },
    },
    {
      name: "agent-not-to-delegate-service",
      severity: "error",
      comment: "Агент не зависит от сервиса делегирования (ARCH7 §2.5).",
      from: { path: "^lib/mcp-hub/agent/" },
      to: { path: "^lib/mcp-hub/delegate/service\\.ts$" },
    },
  ],
  options: {
    includeOnly: "^lib/",
    doNotFollow: { path: "node_modules" },
    exclude: { path: "\\.d\\.ts$" },
    moduleSystems: ["es6", "cjs"],
    tsPreCompilationDeps: false,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      extensions: [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json"],
      mainFields: ["module", "main", "types", "typings"],
    },
    skipAnalysisNotInRules: true,
  },
}
