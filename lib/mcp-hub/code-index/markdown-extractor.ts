/**
 * Markdown-экстрактор (ТЗ-c18 v2, этап D): заголовки #..###### как разделы
 * md_section с точными границами строк; кодовые заборы ```/~~~ не разбираются
 * как заголовки (строка «# пример» внутри листинга — не раздел).
 */

export interface MdSection {
  level: number
  title: string
  startLine: number
  endLine: number
}

/** Заголовки markdown с границами разделов (до следующего заголовка того же уровня). */
export function extractMarkdownSections(text: string): MdSection[] {
  const lines = text.split("\n")
  const headings: Array<{ level: number; title: string; line: number }> = []
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:```|~~~)/.test(lines[i])) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i])
    if (match) headings.push({ level: match[1].length, title: match[2].trim(), line: i + 1 })
  }
  return headings.map((heading, idx) => {
    let end = lines.length
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j].level <= heading.level) {
        end = headings[j].line - 1
        break
      }
    }
    return { level: heading.level, title: heading.title, startLine: heading.line, endLine: Math.max(end, heading.line) }
  })
}
