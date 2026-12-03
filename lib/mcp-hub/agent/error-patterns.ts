const ERROR_PATTERNS = [
  /\b\w*(Error|Exception)\b[:\s]/,
  /\berror(?:\[\w+\])?(?:\s+\w+\d+)?[:\s]/i,
  /^\s*(E|F)\s{2,}\S/,
  /\b(FAIL|FAILED|ERROR)\b/,
  /[✗✕×]\s/,
  /npm ERR!|ERR_PNPM_|yarn error/i,
  /\b(panic|fatal|Traceback|Segmentation fault|core dumped|Killed|OOM|out of memory)\b/i,
  /\bexit (code|status)[:= ]\s*[1-9]\d*/i,
  /^\s*at\s+.+:\d+(?::\d+)?\)?$/,
  /^\s*File ".+", line \d+/,
  /^\s*-->\s+\S+:\d+:\d+/,
]
const WARNING_PATTERN = /warning(?:\[\w+\])?:/i
const RUNNER_SUMMARY = /Tests:|\d+\s+(?:passing|failing|failed|passed)|error: could not compile|Found \d+ errors/i
export function errorWindows(text: string): { lines: string[]; count: number; summaries: string[]; warnings: string[] } {
  const lines = text.split('\n'), selected = new Set<number>()
  let count = 0
  lines.forEach((line, index) => {
    if (!ERROR_PATTERNS.some(rule => rule.test(line)) && !RUNNER_SUMMARY.test(line)) return
    count++
    for (let i = Math.max(0, index - 2); i <= Math.min(lines.length - 1, index + 2); i++) selected.add(i)
  })
  const seen = new Map<string, { index: number; count: number }>()
  for (const index of [...selected].sort((a, b) => a - b)) {
    const previous = seen.get(lines[index])
    if (previous) previous.count++
    else seen.set(lines[index], { index, count: 1 })
  }
  return { count, lines: [...seen].map(([line, item]) => `${item.index + 1}: ${line}${item.count > 1 ? ` ×${item.count}` : ''}`), summaries: lines.filter(line => RUNNER_SUMMARY.test(line)), warnings: [...new Set(lines.filter(line => WARNING_PATTERN.test(line)))] }
}
