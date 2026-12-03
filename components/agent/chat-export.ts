/**
 * Экспорт содержимого чата в плоский текст для кнопки «копировать чат».
 * Принцип: НИЧЕГО не прячем — в текст попадает всё, что есть в истории,
 * включая содержимое свёрнутых в UI блоков (размышления, аргументы и
 * результаты инструментов, диффы, служебные заметки, подтверждения).
 * Картинки заменяются пометкой: base64 в буфере обмена бесполезен.
 */
import type { AgentChat, AgentMessage, ToolCallRecord } from "@/lib/mcp-hub/agent/types"

const SEP = "\n" + "=".repeat(60) + "\n"

function ts(at: number): string {
  return new Date(at).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
}

function formatTool(tc: ToolCallRecord): string {
  const lines: string[] = []
  const status = tc.isError ? "ОШИБКА" : "ок"
  lines.push(`  [инструмент] ${tc.name} — ${status}, ${Math.round(tc.durationMs)}мс`)
  if (tc.args && tc.args !== "{}") lines.push(`    аргументы: ${tc.args}`)
  if (tc.result) lines.push(`    результат: ${tc.result}`)
  if (tc.fileDiff) lines.push(`    дифф:\n${tc.fileDiff.replace(/^/gm, "      ")}`)
  if (tc.visionModel) lines.push(`    (изображение распознано vision-моделью ${tc.visionModel})`)
  if (tc.images?.length) lines.push(`    (изображений в результате: ${tc.images.length} — не копируются)`)
  return lines.join("\n")
}

function formatMessage(m: AgentMessage, notes?: Array<{ text: string; at: number }>): string {
  switch (m.role) {
    case "user": {
      const parts = [`ПОЛЬЗОВАТЕЛЬ (${ts(m.at)}):`, m.text]
      const att = m.attachments?.map((a) => a.displayName) ?? []
      if (att.length) parts.push(`[вложения: ${att.join(", ")}]`)
      return parts.filter(Boolean).join("\n")
    }
    case "assistant": {
      const parts: string[] = [`АССИСТЕНТ${m.model ? ` (${m.model})` : ""} (${ts(m.at)}):`]
      if (m.thinking) parts.push(`[размышления]\n${m.thinking}`)
      // Хронология хода: вызовы и заметки сливаются по времени (заметки
      // пишутся в момент события, сообщение со всеми вызовами — в конце хода;
      // у старых записей нет at — идут первыми, как в UI).
      const timeline = [
        ...(m.toolCalls ?? []).map((tc) => ({ at: tc.at ?? 0, text: formatTool(tc) })),
        ...(notes ?? []).map((n) => ({ at: n.at, text: `  [заметка] ${n.text} (${ts(n.at)})` })),
      ].sort((a, b) => a.at - b.at)
      if (timeline.length) parts.push(timeline.map((t) => t.text).join("\n"))
      if (m.text) parts.push(m.text)
      if (m.stopped) parts.push("[ход оборван кнопкой «Остановить» — текст частичный]")
      return parts.join("\n")
    }
    case "plan":
      return `ПЛАН (${ts(m.at)}):\n${m.text}`
    case "confirm-request": {
      const parts = [`[запрос подтверждения] инструмент ${m.toolName} (${ts(m.at)})`, `  аргументы: ${m.args}`]
      if (m.diffPreview) parts.push(`  дифф-превью:\n${m.diffPreview.replace(/^/gm, "    ")}`)
      return parts.join("\n")
    }
    case "confirm-answer":
      return `[ответ на подтверждение] ${m.approved ? "разрешено" : "отклонено"}${m.alwaysAllow ? " (всегда разрешать такие)" : ""} (${ts(m.at)})`
    case "question-request":
      return `[вопрос агента] ${m.question}${m.options.length ? `\n  варианты: ${m.options.join(" | ")}` : ""} (${ts(m.at)})`
    case "question-answer":
      return `[ответ пользователя${m.auto ? ", автоматический" : ""}] ${m.answer} (${ts(m.at)})`
    case "system-note":
      return `[заметка] ${m.text} (${ts(m.at)})`
  }
}

/**
 * Полный текст чата: заголовок + все сообщения через разделитель.
 * Пробег заметок перед сообщением ассистента вливается в его хронологию
 * (та же группировка, что в ленте UI); прочие заметки — отдельными блоками.
 */
export function formatChatAsText(chat: AgentChat): string {
  const header = `Чат: ${chat.title || chat.id}`
  const out: string[] = [header]
  const src = chat.messages
  for (let i = 0; i < src.length; i++) {
    if (src[i].role === "system-note") {
      let j = i
      while (j < src.length && src[j].role === "system-note") j++
      if (j < src.length && src[j].role === "assistant") {
        const run = src.slice(i, j) as Array<{ text: string; at: number }>
        out.push(formatMessage(src[j], run.map((n) => ({ text: n.text, at: n.at }))))
        i = j
        continue
      }
    }
    out.push(formatMessage(src[i]))
  }
  return out.join(SEP)
}
