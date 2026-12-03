import fs from 'node:fs'
import path from 'node:path'
import { vi } from 'vitest'

export interface HttpFixture {
  name: string
  request: { url: string; headers?: Record<string, string>; bodyShape?: Record<string, unknown[]> }
  response: { status: number; body?: unknown; sse?: unknown[] }
}
const dir = path.join(__dirname, '..', 'fixtures', 'http')
export const loadFixture = (name: string): HttpFixture => JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'))

const betaSet = (value: string | undefined) => (value ?? '').split(',').map(item => item.trim()).filter(Boolean).sort()
/** Значения по пути `a.b[*].c`: массивы раскрываются, повторы убираются. */
export function collect(value: unknown, shape: string): unknown[] {
  let nodes: unknown[] = [value]
  for (const part of shape.split('.')) {
    const wildcard = part.endsWith('[*]'), key = wildcard ? part.slice(0, -3) : part
    nodes = nodes.flatMap(node => {
      const next = node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined
      return next === undefined ? [] : wildcard ? (Array.isArray(next) ? next : []) : [next]
    })
  }
  return [...new Set(nodes.map(node => JSON.stringify(node)))].map(node => JSON.parse(node))
}
const same = (a: unknown[], b: unknown[]) => JSON.stringify([...a].map(x => JSON.stringify(x)).sort()) === JSON.stringify([...b].map(x => JSON.stringify(x)).sort())

export function diffRequest(fixture: HttpFixture, url: string, headers: Record<string, string>, body: unknown): string[] {
  const problems: string[] = []
  if (new URL(url).pathname !== new URL(fixture.request.url).pathname) problems.push(`path: ожидали ${new URL(fixture.request.url).pathname}, получили ${new URL(url).pathname}`)
  for (const [name, expected] of Object.entries(fixture.request.headers ?? {})) {
    const actual = headers[name] ?? headers[name.toLowerCase()]
    const want = name.toLowerCase() === 'anthropic-beta' ? betaSet(expected) : [expected], got = name.toLowerCase() === 'anthropic-beta' ? betaSet(actual) : [actual]
    if (JSON.stringify(want) !== JSON.stringify(got)) problems.push(`header ${name}: ожидали ${JSON.stringify(want)}, получили ${JSON.stringify(got)}`)
  }
  for (const [shape, expected] of Object.entries(fixture.request.bodyShape ?? {})) {
    const actual = collect(body, shape)
    if (!same(actual, expected)) problems.push(`body ${shape}: ожидали ${JSON.stringify(expected)}, получили ${JSON.stringify(actual)}`)
  }
  return problems
}

/** Подменяет global fetch: i-й вызов сверяется с i-й фикстурой. Несовпадение — Error в самом fetch и в assertReplayed(). */
export function installReplayFetch(fixtures: HttpFixture[]) {
  const mismatches: string[] = []
  let index = 0
  const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
    const fixture = fixtures[index++]
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
    if (!fixture) { const message = `лишний запрос #${index} на ${url}`; mismatches.push(message); throw new Error(message) }
    const problems = diffRequest(fixture, url, Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), init?.body ? JSON.parse(String(init.body)) : undefined)
    if (problems.length) { const message = `[${fixture.name}] запрос не совпал с фикстурой:\n  ${problems.join('\n  ')}`; mismatches.push(message); throw new Error(message) }
    if (fixture.response.sse) return new Response(fixture.response.sse.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', { status: fixture.response.status, headers: { 'content-type': 'text/event-stream' } })
    return new Response(JSON.stringify(fixture.response.body ?? {}), { status: fixture.response.status, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', spy)
  return {
    calls: spy,
    assertReplayed() {
      if (mismatches.length) throw new Error(mismatches.join('\n'))
      if (index !== fixtures.length) throw new Error(`использовано ${index} фикстур из ${fixtures.length}`)
    },
  }
}
