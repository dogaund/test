import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { distribution } from "./metrics.mjs"
import {contextAcceptance} from './context-metrics.mjs'
export async function report(directory, billingFile) {
  const runs = JSON.parse(readFileSync(path.join(directory, "runs.json"), "utf8")), groups = new Map()
  for (const run of runs) {
    const key = [run.stage, run.configuration, run.agent, run.task].join("/")
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(run)
  }
  const rows = [...groups.entries()].map(([key, values]) => ({ key, stage: values[0].stage, configuration: values[0].configuration, agent: values[0].agent, task: values[0].task, group: values[0].group, successRate: values.filter(value => value.success).length / values.length, repetitions: values.length, cost: distribution(values.map(value => value.cost)), cacheShare: distribution(values.map(value => value.inputTokens > 0 && value.cacheReadInputTokens !== null ? value.cacheReadInputTokens / value.inputTokens : null)), firstRequestCacheShare: distribution(values.map(value => value.firstRequestCacheShare)), durationMs: distribution(values.map(value => value.durationMs)), metrics: Object.fromEntries(["inputTokens", "outputTokens", "reasoningTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "iterations", "toolCalls", "compressions", "emergencyCompressions", "ttftMs"].map(key => [key, distribution(values.map(value => value[key]))])), missingMetrics: [...new Set(values.flatMap(value => value.missingMetrics ?? []))] }))
  const opencodeBetter = rows.filter(row => row.agent === "opencode" && rows.some(other => other.agent === "hub" && other.stage === row.stage && other.configuration === row.configuration && other.task === row.task && (row.successRate > other.successRate || row.successRate === other.successRate && row.cost.median !== null && other.cost.median !== null && row.cost.median < other.cost.median)))
  let billing = []
  const measured = runs.length > 0 && runs.every(run => run.dry === false)
  const validCost = value => typeof value === "number" && Number.isFinite(value) && value >= 0
  if (billingFile) {
    const billed = JSON.parse(readFileSync(billingFile, "utf8"))
    billing = runs.filter(run => Object.hasOwn(billed, run.runId) && validCost(billed[run.runId]) && validCost(run.cost)).map(run => ({ runId: run.runId, configuration: run.configuration, calculated: run.cost, billed: billed[run.runId], delta: run.cost - billed[run.runId], match: Math.abs(run.cost - billed[run.runId]) <= Math.max(.000001, billed[run.runId] * .01) }))
  }
  const uniqueRunIds = runs.every(run => typeof run.runId === "string" && run.runId.length > 0) && new Set(runs.map(run => run.runId)).size === runs.length
  const billingVerified = measured && uniqueRunIds && billing.length === runs.length && billing.every(row => row.match)
  let acceptance = runs.some(run => run.group === 'context') ? contextAcceptance(runs) : "not-evaluated: требуются базовый и итоговый этапы, полный набор метрик и сверка биллинга"
  if (typeof acceptance === 'object' && !billingVerified) {
    acceptance = { ...acceptance, status: acceptance.status === 'failed' ? 'failed' : 'blocked', reasons: [...acceptance.reasons, 'Не подтверждена сверка биллинга каждого уникального реального прогона (допуск 1%)'] }
  }
  const contextEconomics=[...groups.entries()].filter(([,values])=>values.some(value=>value.group==='context')).map(([key,values])=>({key,metrics:Object.fromEntries(['compaction_cost','cache_rewrite_cost','gross_context_savings','net_context_savings','repeated_actions_after_compaction','repeat_actions_per_compaction'].map(name=>[name,distribution(values.map(value=>value[name]))]))}))
  const result = { contextEconomics,generatedAt: new Date().toISOString(), measured, rows, opencodeBetter, billing, billingVerified, versions: Object.fromEntries(runs.map(run => [run.stage, run.versions])), modelsDevHash: runs[0]?.snapshotHash ?? null, modelsDevHashesByStage: Object.fromEntries(runs.map(run => [run.stage, run.snapshotHash])), acceptance }
  const display = value => value === null ? "нет данных" : value.toFixed(4)
  const markdown = ["# Сравнение MCP Hub и opencode", "", result.measured ? "Реальные прогоны; критерии приёмки отдельно требуют базовой линии и сверки биллинга." : "СУХОЙ ПРОГОН: не является измерением стоимости или качества моделей.", "", "| Этап / конфигурация | Агент | Задача | Успех | Стоимость: медиана [min; max] | Доля кеша |", "|---|---|---|---:|---:|---:|", ...rows.map(row => `| ${row.stage}/${row.configuration} | ${row.agent} | ${row.task} | ${(row.successRate * 100).toFixed(0)}% | ${display(row.cost.median)} [${display(row.cost.min)}; ${display(row.cost.max)}] | ${display(row.cacheShare.median)} |`), "", "## Где opencode лучше", ...opencodeBetter.map(row => `- ${row.configuration}/${row.task}: успех ${(row.successRate * 100).toFixed(0)}%, стоимость ${display(row.cost.median)}.`), ...(opencodeBetter.length ? [] : ["Нет подтверждённых преимуществ в загруженных данных; это не доказательство их отсутствия."]), "", "## Ограничения", `- Биллинг: ${result.billingVerified ? "сопоставлен, расхождения в допуске 1%" : "не подтверждён"}.`, ...rows.filter(row => row.missingMetrics.length).map(row => `- ${row.key}: нет метрик ${row.missingMetrics.join(", ")}.`), "- Неполные метрики не заменяются нулями и не доказывают выполнение критериев ТЗ.", "", `models.dev SHA-256: ${result.modelsDevHash}`, `Версии: ${JSON.stringify(result.versions)}`].join("\n")
  const economics=['','## Экономика сжатия (USD) и повторы после сжатия','| Прогон | Сводки | Перезапись кеша | Валовая экономия | Чистая экономия | Повторы / сжатие |','|---|---:|---:|---:|---:|---:|',...contextEconomics.map(row=>`| ${row.key} | ${display(row.metrics.compaction_cost.median)} | ${display(row.metrics.cache_rewrite_cost.median)} | ${display(row.metrics.gross_context_savings.median)} | ${display(row.metrics.net_context_savings.median)} | ${display(row.metrics.repeat_actions_per_compaction.median)} |`),'Отсутствующие значения не заменяются нулями; целевой предел повторов — не более 1 на сжатие.'].join('\n')
  writeFileSync(path.join(directory, "report.json"), JSON.stringify(result, null, 2)); writeFileSync(path.join(directory, "report.md"), markdown+(contextEconomics.length?economics:''))
  return result
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await report(path.resolve(process.argv[2]), process.argv[3])
