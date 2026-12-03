/** Общие помощники текста результата инструмента (MCP CallToolResult). */

/** Сумма символов текстовых блоков результата. */
export function countResultChars(result: unknown): number {
  const record = result as { content?: Array<{ type?: string; text?: string }> }
  if (!Array.isArray(record?.content)) return 0
  return record.content.reduce(
    (sum, block) => sum + (block?.type === "text" && typeof block.text === "string" ? block.text.length : 0),
    0,
  )
}

/** Текст первой непустой ошибки результата с isError (иначе null). */
export function extractErrorText(result: unknown): string | null {
  const record = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> }
  if (record?.isError !== true || !Array.isArray(record.content)) return null
  for (const block of record.content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim() !== "") return block.text
  }
  return null
}

export const isErrorResult = (result: unknown): boolean => (result as { isError?: boolean } | null | undefined)?.isError === true

/**
 * ARCH7 §7.1 (этап 7.6, долг 7.4): входящий resource_link (и встроенный resource
 * без текста) — одной строкой с именем, адресом, типом и размером. Прежде такие
 * блоки у чата и воркера молча пропадали: модель не знала, что ресурс есть.
 * null — блок не ссылка на ресурс.
 */
export function resourceLinkLine(block: { type?: string; [key: string]: unknown }): string | null {
  const link = block.type === "resource_link" ? block : block.type === "resource" && block.resource && typeof block.resource === "object" ? block.resource as Record<string, unknown> : null
  if (!link || typeof link.uri !== "string") return null
  if (block.type === "resource" && typeof link.text === "string") return link.text
  const name = typeof link.name === "string" && link.name ? link.name : typeof link.title === "string" ? link.title : ""
  const size = typeof link.size === "number" && link.size >= 0 ? (link.size >= 1024 * 1024 ? `${(link.size / 1024 / 1024).toFixed(1)} МБ` : link.size >= 1024 ? `${Math.round(link.size / 1024)} КБ` : `${link.size} Б`) : ""
  const mime = typeof link.mimeType === "string" ? link.mimeType : ""
  const meta = [mime, size].filter(Boolean).join(", ")
  return `[ресурс${name ? ` «${name}»` : ""}: ${link.uri}${meta ? ` (${meta})` : ""}]`
}
