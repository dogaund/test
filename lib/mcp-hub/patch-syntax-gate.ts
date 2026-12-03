/**
 * ARCH7 §4.2 (этап 7.6, эксперимент X6 — методика patch-syntax-check): проверка
 * синтаксиса apply_patch ДО записи. План патча уже посчитан в памяти (staged);
 * каждый новый текст разбирается быстрым парсером языка (TypeScript для
 * JS/TS/JSX/TSX, JSON.parse, postcss для CSS). Если появилась НОВАЯ ошибка —
 * её не было в файле до правки, — файлы не меняются, а модель получает строку
 * ошибки и 3 строки контекста вокруг неё (SWE-agent: правка, проверенная
 * линтером до применения, +3 п. п.).
 *
 * Уже сломанный до правки файл не блокируется: патч мог как раз чинить его.
 */
import { PreExecutionError } from "./pre-execution-error"
import { inMemorySyntaxProblem } from "./agent/post-patch-check"

interface StagedWrite { path: string; content?: string; remove?: boolean }
interface BeforeReader { exists(p: string): boolean; read(p: string): string }

/** Строки контекста вокруг ошибки (по 3 с каждой стороны), с номерами. */
function contextAround(text: string, line: number): string {
  const lines = text.split("\n")
  const from = Math.max(1, line - 3)
  const to = Math.min(lines.length, line + 3)
  const out: string[] = []
  for (let n = from; n <= to; n++) out.push(`${n === line ? ">" : " "}${String(n).padStart(5)}  ${lines[n - 1] ?? ""}`)
  return out.join("\n")
}

/**
 * Бросает PreExecutionError, если патч вносит новую синтаксическую ошибку.
 * Ничего не пишет; вызывается между планированием патча и applyBatch.
 */
export function patchSyntaxRegressions(staged: readonly StagedWrite[], io: BeforeReader): void {
  const problems: string[] = []
  for (const op of staged) {
    if (op.remove || typeof op.content !== "string") continue
    const after = inMemorySyntaxProblem(op.content, op.path)
    if (!after) continue
    let before: string | null = null
    try { before = io.exists(op.path) ? io.read(op.path) : null } catch { before = null }
    if (before !== null && inMemorySyntaxProblem(before, op.path)) continue
    problems.push(`${op.path}:${after.line}: ${after.message}\n${contextAround(op.content, after.line)}`)
    if (problems.length >= 3) break
  }
  if (!problems.length) return
  throw new PreExecutionError(
    `apply_patch: правка вносит синтаксическую ошибку — ни один файл не изменён (проверка до записи).\n${problems.join("\n\n")}\nИсправь патч и повтори вызов.`,
  )
}
