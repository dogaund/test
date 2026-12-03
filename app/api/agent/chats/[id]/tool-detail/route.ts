import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { getChat } from "@/lib/mcp-hub/agent/store"
export const dynamic = "force-dynamic"
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const { id } = await context.params, query = new URL(request.url).searchParams
  const index = Number(query.get("message")), offset = Math.max(0, Math.floor(Number(query.get("offset"))) || 0)
  if (!Number.isSafeInteger(index) || index < 0) return Response.json({ error: "Некорректный индекс сообщения" }, { status: 400 })
  const chat = getChat(id), message = chat?.messages[index]
  const tool = message?.role === "assistant" ? message.toolCalls?.find((call) => call.callId === query.get("call")) : undefined
  if (!tool) return Response.json({ error: "Вызов инструмента не найден; обновите историю" }, { status: 404 })
  const text = `Аргументы\n${tool.args}\n\nРезультат\n${tool.result}${tool.fileDiff ? `\n\nДифф\n${tool.fileDiff}` : ""}`
  const start = Math.min(offset, text.length), end = Math.min(start + 20_000, text.length)
  return Response.json({ text: text.slice(start, end), offset: start, total: text.length, nextOffset: end < text.length ? end : null }, { headers: { "cache-control": "no-store" } })
}
