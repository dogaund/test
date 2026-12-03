/**
 * ARCH7 §2.2, §4 (этапы 7.2, 7.6): реестр алиасов имён инструментов для стадии
 * `resolve`. Старое имя работает одну мажорную версию, пишет предупреждение
 * в телеметрию и НЕ попадает в схемы (гард R31-no-tool-alias-in-schema).
 * Сохранённая история чатов не переписывается: старые имена в ней
 * разрешаются через этот реестр при исполнении.
 *
 * Этап 7.6 (§4.2): context__recall → recall, code_impact → code_refs(depth: 2).
 *
 * Этап 7.6b (§4.2, «fs__read_text_file, fs__read_file → алиас на read_file_range»):
 * читатели filesystem-сервера перенаправляются на единый читатель, но только
 * для агента (чат, воркер) — AGENT_READER_ALIASES (defaults/core-tools.ts). Внешнему клиенту (trusted и
 * прочие профили) старое имя исполняет filesystem-сервер, как до этапа: формат
 * ответа (текст без номеров строк) — часть его контракта (§2.3). Монотонность
 * запрета (§2.6) сохраняется: правила deny/ask/allow проверяются по ОБОИМ
 * именам и по исходным аргументам (стадия access); журнал вызовов пишет
 * логический вызов (исходное имя и отпечаток исходных аргументов после
 * нормализации по схеме сервера), а исполнитель — отдельным полем executedAs,
 * поэтому один сценарий через чат и /api/mcp trusted даёт одинаковые записи
 * (критерий 7.4).
 */
import { recordAlias } from "./telemetry"

/** Старое имя → каноническое. */
export const TOOL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  // Один инструмент дочитки для всех потребителей (§2.2): recall(id, offset?).
  read_result: "recall",
  hub__read_result: "recall",
  hub__recall: "recall",
  context__recall: "recall",
  // Ссылки — один инструмент code_refs(depth?) (§4.2).
  code_impact: "code_refs",
  hub__code_impact: "code_refs",
})

/** Каноническое имя без записи в телеметрию (разрешение whitelist воркера). */
export function aliasTarget(name: string): string {
  return TOOL_ALIASES[name] ?? name
}

/** Каноническое имя вызова (с записью в телеметрию, если сработал алиас). */
export function canonicalToolAlias(name: string): string {
  const target = aliasTarget(name)
  if (target !== name) recordAlias(name, target)
  return target
}

/**
 * Аргументы старого инструмента → аргументы канонического (§4.2):
 * code_impact {target, path?} → code_refs {target, path?, depth: 2}.
 * Для прочих алиасов аргументы не меняются.
 */
export function aliasArguments(from: string, to: string, args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (from === to || !args) return args
  if (to === "code_refs" && (from === "code_impact" || from === "hub__code_impact")) return { depth: 2, ...args }
  return args
}

/**
 * Аргументы читателя filesystem-сервера → аргументы read_file_range:
 * {path, head?, tail?} → {path, offset: 1, limit: head} | {path, tail}.
 * null — перенести нельзя (нет строкового path): вызов исполняет сервер, как раньше.
 */
export function readerAliasArguments(args: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!args) return null
  // Синонимы поля пути (§5.4) — те же, что у normalize-args.
  const filePath = [args.path, args.file, args.filepath, args.file_path, args.filePath].find((value): value is string => typeof value === "string" && value.length > 0)
  if (!filePath) return null
  const head = typeof args.head === "number" && Number.isFinite(args.head) && args.head > 0 ? Math.floor(args.head) : 0
  const tail = typeof args.tail === "number" && Number.isFinite(args.tail) && args.tail > 0 ? Math.floor(args.tail) : 0
  if (head && tail) return null // filesystem-сервер отвечает ошибкой — пусть ответит он же
  if (head) return { path: filePath, offset: 1, limit: head }
  if (tail) return { path: filePath, tail }
  return { path: filePath }
}
