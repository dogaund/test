/**
 * ARCH7 §5.4 (этап 7.2): стадия `normalize-args` — терпимое чтение
 * аргументов модели по `inputSchema` инструмента. Обобщает разовые починки
 * хаба в правила по схеме:
 *
 *  - строка → число/булево, если схема требует такой тип;
 *  - одиночное значение → массив из одного элемента;
 *  - известные синонимы полей (`file`/`filepath`/`file_path`/`filePath` → `path`);
 *  - относительный путь → путь от папки проекта;
 *  - лишние поля отбрасываются (только при `additionalProperties: false`).
 *
 * Нормализация недопустима для опасных инструментов (класс write/shell или
 * `destructiveHint`): их аргументы уходят как есть — сервер валидирует сам,
 * а правка плоской формы `edit_file` остаётся повтором стадии `post`.
 * Каждое срабатывание пишется в телеметрию (recordNormalization).
 */
import path from "node:path"

type Schema = { type?: unknown; properties?: Record<string, Schema>; additionalProperties?: unknown; items?: Schema; description?: string }

export interface NormalizeOutcome {
  args: Record<string, unknown> | undefined
  /** Сработавшие правила: «поле:правило». */
  applied: string[]
}

const PATH_SYNONYMS = ["file", "filepath", "file_path", "filePath"] as const
/** Поля, которые хаб читает сам и которых нет в схемах серверов. */
const HUB_ARGS = new Set(["since"])

const typesOf = (schema: Schema | undefined): string[] => {
  const t = schema?.type
  return typeof t === "string" ? [t] : Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : []
}

const looksLikePathField = (name: string, schema: Schema | undefined): boolean =>
  /^(?:path|paths|file|filepath|file_path|filePath|source|destination|directory|dir|root)$/.test(name) && (typesOf(schema).includes("string") || typesOf(schema).includes("array"))

function coerce(value: unknown, schema: Schema | undefined, field: string, applied: string[], projectDir: string | undefined): unknown {
  const types = typesOf(schema)
  if (!types.length) return value
  if (typeof value === "string") {
    if (!types.includes("string")) {
      if ((types.includes("number") || types.includes("integer")) && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
        const n = Number(value.trim())
        if (!types.includes("integer") || Number.isInteger(n)) { applied.push(`${field}:string→number`); return n }
      }
      if (types.includes("boolean") && /^(?:true|false)$/i.test(value.trim())) { applied.push(`${field}:string→boolean`); return value.trim().toLowerCase() === "true" }
      if (types.includes("array")) { applied.push(`${field}:value→array`); return [coerce(value, schema?.items, `${field}[]`, applied, projectDir)] }
    }
    if (projectDir && looksLikePathField(field.replace(/\[\]$/, ""), schema) && value && !value.startsWith("~") && !path.isAbsolute(value) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      applied.push(`${field}:relative→project`)
      return path.join(projectDir, value)
    }
    return value
  }
  if (Array.isArray(value)) return types.includes("array") && schema?.items ? value.map(item => coerce(item, schema.items, `${field}[]`, applied, projectDir)) : value
  if (value !== undefined && value !== null && types.includes("array") && !types.includes(typeof value)) {
    applied.push(`${field}:value→array`)
    return [value]
  }
  return value
}

/**
 * Нормализация аргументов вызова. `dangerous` — инструмент класса write/shell
 * или с destructiveHint: аргументы не трогаются.
 */
export function normalizeToolArgs(
  args: Record<string, unknown> | undefined,
  inputSchema: Record<string, unknown> | undefined,
  opts: { dangerous: boolean; projectDir?: string },
): NormalizeOutcome {
  const schema = inputSchema as Schema | undefined
  const props = schema?.properties
  if (opts.dangerous || !args || !props || typeof props !== "object") return { args, applied: [] }
  const applied: string[] = []
  const out: Record<string, unknown> = { ...args }
  if ("path" in props && !("path" in out)) {
    const synonym = PATH_SYNONYMS.find(key => !(key in props) && typeof out[key] === "string")
    if (synonym) { out.path = out[synonym]; delete out[synonym]; applied.push(`${synonym}:synonym→path`) }
  }
  for (const [field, value] of Object.entries(out)) {
    const propSchema = props[field]
    if (!propSchema) continue
    const next = coerce(value, propSchema, field, applied, opts.projectDir)
    if (next !== value) out[field] = next
  }
  if (schema?.additionalProperties === false) {
    for (const field of Object.keys(out)) {
      if (field in props || HUB_ARGS.has(field)) continue
      delete out[field]
      applied.push(`${field}:dropped`)
    }
  }
  return applied.length ? { args: out, applied } : { args, applied }
}
