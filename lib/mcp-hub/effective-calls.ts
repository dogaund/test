export interface EffectiveCall {
  name: string
  arguments: Record<string, unknown>
}

/** ТЗ-3 (B6): вход effectiveCalls допускает сериализованные JSON-строкой
 *  аргументы (record.args из turnRecords) — они разворачиваются как объекты. */
export interface EffectiveCallInput {
  name: string
  arguments: Record<string, unknown> | string | undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try { return record(JSON.parse(value)) } catch { return undefined }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Bound recursion and refuse to silently classify malformed wrappers as reads.
 *  ТЗ-3 (B6): аргументы-строки (сериализованный record.args из turnRecords)
 *  разворачиваются как объекты — раньше call.arguments.name у строки был
 *  undefined, и чтения через call_tool/batch_call не признавались чтениями
 *  (evidenceCallId в recovery__resolve, префетч, isReadOnlyCall). */
export function effectiveCalls(call: EffectiveCallInput, depth = 0): EffectiveCall[] {
  const args = record(call.arguments) ?? {}
  if (depth >= 16) return [{ name: call.name, arguments: args }]
  const name = call.name.split('__').at(-1)
  if (name === 'call_tool') {
    const inner = args.name
    const innerArgs = record(args.arguments ?? {})
    return typeof inner === 'string' && innerArgs
      ? effectiveCalls({ name: inner, arguments: innerArgs }, depth + 1) : [{ name: call.name, arguments: args }]
  }
  if (name === 'batch_call') {
    const calls = args.calls
    if (!Array.isArray(calls) || !calls.length) return [{ name: call.name, arguments: args }]
    return calls.flatMap(value => {
      const child = record(value)
      const childArgs = record(child?.arguments ?? {})
      return typeof child?.name === 'string' && childArgs
        ? effectiveCalls({ name: child.name, arguments: childArgs }, depth + 1) : [{ name: call.name, arguments: args }]
    })
  }
  return [{ name: call.name, arguments: args }]
}

export function toolParts(name: string): { server: string; tool: string } {
  const at = name.lastIndexOf('__')
  return at < 0 ? { server: 'hub', tool: name } : { server: name.slice(0, at), tool: name.slice(at + 2) }
}
