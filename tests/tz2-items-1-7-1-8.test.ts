import { describe, expect, it } from 'vitest'
import { parseHistorySummary } from '../lib/mcp-hub/history-summary'
import { estimateTextTokens } from '../lib/mcp-hub/agent/token-estimate'

describe('TZ2 1.4: заголовки сводки, оформленные жирным (формат nemotron)', () => {
  const body = (heading: (n: number, title: string) => string) =>
    `<summary>\n${heading(1, 'Исходный запрос')}\nМигрировать payments.\n${heading(2, 'Цель')}\nasync/await\n${heading(7, 'Следующий шаг')}\nзапустить тесты\n${heading(8, 'Проверки')}\npnpm test\n</summary>`

  it.each([
    ['обычные', (n: number, t: string) => `${n}. ${t}`],
    ['markdown', (n: number, t: string) => `## ${n}. ${t}`],
    ['жирные', (n: number, t: string) => `**${n}. ${t}**`],
    ['жирные с markdown', (n: number, t: string) => `### **${n}. ${t}**`],
  ])('принимает %s заголовки', (_name, heading) => {
    const parsed = parseHistorySummary(body(heading), [])
    expect(parsed.rows.pending[0].text).toContain('запустить тесты')
    expect(parsed.rows.goal[0].text).toContain('Мигрировать payments')
    expect(parsed.rows.goal[0].text).not.toContain('async/await')
  })
})

describe('TZ2 1.8: оценщик токенов', () => {
  it('не занижает эмодзи сильнее, чем в замере NVIDIA', () => {
    const text = '🚀✅🔥📦🧪'.repeat(445)
    const measuredByNvidia = 8454
    expect(estimateTextTokens(text) / measuredByNvidia).toBeGreaterThan(0.75)
  })

  it('миллион символов оценивается за разумное время', () => {
    const text = 'Строка журнала сервиса: запрос обработан. '.repeat(25_000)
    const started = performance.now()
    estimateTextTokens(text)
    expect(performance.now() - started).toBeLessThan(500)
  })
})
