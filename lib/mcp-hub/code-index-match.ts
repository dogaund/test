import type { AggregatedTool } from "./meta-tools"
/**
 * X18: совпадение запроса search_tools с отложенными инструментами индекса — по словам
 * имени и описания (каскад поиска хаба индексирует только серверные инструменты).
 */
export function matchCodeIndexTools(tools: readonly AggregatedTool[], query: string): AggregatedTool[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(w => w.length >= 3)
  if (!words.length) return []
  const score = (tool: AggregatedTool) => {
    const hay = `${tool.name.replace(/_/g, " ")} ${tool.name} ${tool.description ?? ""}`.toLowerCase()
    return words.filter(w => hay.includes(w)).length
  }
  return tools.map(tool => ({ tool, score: score(tool) })).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name)).map(x => x.tool)
}
