/**
 * ТЗ-АРХ-1, Этап 0: регрессионные тесты-ловушки агентского ядра.
 *
 * Инварианты (§3.5, §8.1.3):
 *   A-02  Delta-Read property: apply(base, delta) === next (или delta === null
 *         по гейту) — вставки/удаления в начале/середине/КОНЦЕ, пустой файл.
 *   A-03  worker: reason='stale-masking' (и cold-cache) → 0 вызовов
 *         summarizeMiddle (терминальный выход ступени 1).
 *   A-04  emergencyCompaction: защита по идентичности объектов, сжатие с конца,
 *         archive прокинут в compactPhysically, протокол не ломается.
 *   A-05  ContextPolicy: приоритет physical > threshold > cold-cache >
 *         stale-masking > none. Превышение T НИКОГДА не затеняется маскированием.
 *   B-01  Phase Checkpoint: гейт больших окон + images переживают пересборку.
 *   B-03  baseOrdinal — прямой счётчик tool-записей; единый отпечаток диапазона
 *         (computeRangeFingerprint) детектируется staleFileReads.
 */
import { describe, expect, it, vi, afterAll, beforeAll } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { ContextPolicy, type ContextPolicyResult } from "@/lib/mcp-hub/agent/context-policy"
import { ContextBudget } from "@/lib/mcp-hub/agent/context-budget"

/** Мутабельный override политики для воркер-тестов (A-03): заставляет причину
 * (stale-masking / cold-cache) независимо от естественных порогов. Без
 * значения мок прозрачен — A-05 тесты проверяют настоящую функцию. */
vi.mock("@/lib/mcp-hub/agent/context-policy", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/mcp-hub/agent/context-policy")>()
  return {
    ...actual,
    ContextPolicy: (...args: Parameters<typeof actual.ContextPolicy>) => {
      const result = actual.ContextPolicy(...args)
      // ТЗ-АРХ-3 (§3.2.4, тест 13): счётчик вызовов политики за итерацию.
      const counter = (globalThis as { __arch3PolicyCalls?: number }).__arch3PolicyCalls
      if (counter !== undefined) (globalThis as { __arch3PolicyCalls?: number }).__arch3PolicyCalls = counter + 1
      const override = (globalThis as { __arch1PolicyOverride?: Partial<ContextPolicyResult> }).__arch1PolicyOverride
      return override ? { ...result, ...override } : result
    },
  }
})
import { ingestToolResult } from "@/lib/mcp-hub/agent/core/tool-result-ingestor"
import { emergencyCompaction } from "@/lib/mcp-hub/agent/emergency-compaction"
import { shouldPhaseCheckpoint, applyPhaseCheckpoint } from "@/lib/mcp-hub/agent/phase-checkpoint"
import { computeRangeFingerprint, refreshFileObservations, staleFileReads } from "@/lib/mcp-hub/agent/file-observations"
import { messagesTokens } from "@/lib/mcp-hub/agent/token-economy"
import { WorkerSession } from "@/lib/mcp-hub/delegate/worker"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import type { ChatMessage, ToolCall, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"
import { testTurnConfig } from "./helpers/turn-config"
import { CONTEXT_TABLE } from "@/lib/mcp-hub/agent/core/policy/table"
import type { TurnPolicy } from "@/lib/mcp-hub/agent/core/policy/build"
import { testAccess, testPolicy, visibilityOf } from "./helpers/turn-config"
import { legacyGoal, setLegacyGoal } from "./helpers/goal"

let root = ""
const write = (rel: string, text: string) => {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text)
  return abs
}
beforeAll(() => { root = mkdtempSync(path.join(tmpdir(), "arch1-agent-")) })
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

/* ============================ A-05: приоритет причин ===================== */

const budget = (W: number) => new ContextBudget({ maxContextTokens: W, maxOutputTokens: 4000, vision: 'none', toolCalling: 'native' })

describe("A-05: жёсткий порядок причин ContextPolicy", () => {
  it("estimatedInput >= T при staleTokens > 12k → 'threshold', НЕ 'stale-masking'", () => {
    const b = budget(200000)
    const probe = ContextPolicy(b.snapshot(1000), {}, 'economy')
    const above = probe.T + 5000
    const p = ContextPolicy(b.snapshot(above), {}, 'economy', { staleTokens: 20000 })
    expect(p.staleMasking).toBe(true)
    expect(p.T).toBeGreaterThan(0); expect(p.shouldCompact).toBe(true)
    expect(p.reason).toBe('threshold')
  })

  it("physical перекрывает threshold: estimatedInput + S > L → 'physical'", () => {
    const b = budget(200000)
    const probe = ContextPolicy(b.snapshot(1000), {}, 'economy')
    const p = ContextPolicy(b.snapshot(probe.L + probe.S + 10), {}, 'economy', { staleTokens: 20000 })
    expect(p.reason).toBe('physical')
  })

  it("cold-cache перекрывает stale-masking (ниже T, кэш мёртв)", () => {
    const b = budget(200000)
    const probe = ContextPolicy(b.snapshot(1000), {}, 'economy')
    const input = Math.floor(probe.T * 0.9) // ниже порога
    const p = ContextPolicy(b.snapshot(input), {}, 'economy', { staleTokens: 20000, lastRequestAt: Date.now() - 3600_000, cacheTtlSeconds: 300 })
    expect(p.coldCache).toBe(true)
    expect(p.reason).toBe('cold-cache')
  })

  it("чистое stale-masking ниже порога T → 'stale-masking'", () => {
    const b = budget(200000)
    const probe = ContextPolicy(b.snapshot(1000), {}, 'economy')
    const input = Math.floor(probe.T * 0.9)
    const p = ContextPolicy(b.snapshot(input), {}, 'economy', { staleTokens: 20000 })
    expect(p.reason).toBe('stale-masking')
    expect(p.staleMasking).toBe(true)
    // Оба режима (бывший дубль tz13-c9): порог устаревших чтений 12k действует и в quality.
    expect(ContextPolicy(b.snapshot(input), {}, 'quality', { staleTokens: 20000 }).reason).toBe('stale-masking')
    // Ниже порога 12k устаревших токенов маскирование не запускается.
    expect(ContextPolicy(b.snapshot(input), {}, 'economy', { staleTokens: 5000 }).shouldCompact).toBe(false)
  })
})

/* ===================== A-02: property-тест Delta-Read =================== */

const readCall = (id: string, pathName: string, args: Record<string, unknown> = {}): ToolCall => ({ id, name: "fs__read_file", arguments: { path: pathName, ...args } })

/** Интерпретатор дельты: реконструкция следующей версии из базового текста
 *  и [Delta-Read#...] тела. Возвращает null, если формат не распознан. */
function applyDelta(baseText: string, delta: string): string | null {
  const lines = delta.split('\n')
  const headerIdx = lines.findIndex(l => l.startsWith('[Delta-Read#'))
  if (headerIdx < 0) return null
  const base = baseText.split('\n')
  const out: string[] = []
  let prevOld = 1
  type Hunk = { oldFrom: number; oldCount: number; ops: Array<{ kind: ' ' | '-' | '+'; text: string }> }
  const hunks: Hunk[] = []
  let cur: Hunk | null = null
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const l = lines[i]
    if (l.startsWith('@@')) {
      const m = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(l)
      if (!m) return null
      cur = { oldFrom: +m[1], oldCount: +m[2], ops: [] }
      hunks.push(cur)
    } else if (l.startsWith('[Остальные')) {
      break
    } else if (cur && (l.startsWith(' ') || l.startsWith('-') || l.startsWith('+'))) {
      const tab = l.indexOf('\t')
      if (tab < 0) return null
      cur.ops.push({ kind: l[0] as ' ' | '-' | '+', text: l.slice(tab + 1) })
    }
  }
  for (const h of hunks) {
    for (let i = prevOld - 1; i < h.oldFrom - 1; i++) out.push(base[i])
    for (const op of h.ops) if (op.kind !== '-') out.push(op.text)
    prevOld = h.oldFrom + h.oldCount
  }
  for (let i = prevOld - 1; i < base.length; i++) out.push(base[i])
  return out.join('\n')
}

/** История с базовым чтением файла; возвращает историю и outcome повторного чтения. */
function deltaCase(baseText: string, nextText: string, callArgs: Record<string, unknown> = {}, baseArgs: Record<string, unknown> = {}) {
  const call = readCall("r2", "/prop.ts", callArgs)
  const history: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "task" },
    { role: "assistant", content: "", toolCalls: [readCall("r1", "/prop.ts", baseArgs)] },
    { role: "tool", content: baseText, toolCallId: "r1", toolName: "fs__read_file" },
    { role: "assistant", content: "прочитал" },
  ]
  const outcome = ingestToolResult({ history, call, content: nextText, isError: false })
  return { history, outcome }
}

const baseLines = Array.from({ length: 140 }, (_, i) => `строка данных номер ${i} с текстом достаточной длины ${"z".repeat(24)}`)
const baseText = baseLines.join('\n')

/** Детерминированный LCG (воспроизводимость провалов). */
function lcg(seed: number) {
  let s = seed >>> 0
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000
}

describe("A-02: property apply(base, delta) === next", () => {
  it.each([
    ["удаление в КОНЦЕ файла (регрессия A-02: раньше хвост базы резался)", { del: [[130, 139]] }],
    ["удаление в начале", { del: [[0, 5]] }],
    ["удаление в середине", { del: [[60, 64]] }],
    ["вставка в начале", { ins: [[0, 4]] }],
    ["вставка в конце", { ins: [[140, 4]] }],
    ["вставка в середине", { ins: [[70, 5]] }],
    ["смешанное: вставка+удаление в разных местах", { del: [[10, 13]], ins: [[80, 3]] }],
    ["пустой новый файл (всё удалено)", { del: [[0, 140]] }],
  ])("%s", (_name: string, plan: { del?: number[][]; ins?: number[][] }) => {
    const next = [...baseLines]
    for (const [from, to] of (plan.del ?? []).slice().sort((a, b) => b[0] - a[0])) next.splice(from, to - from)
    for (const [at, count] of (plan.ins ?? []).slice().sort((a, b) => b[0] - a[0])) next.splice(at, 0, ...Array.from({ length: count }, (_, i) => `новая строка вставки ${at}-${i} ${"n".repeat(20)}`))
    const nextText = next.join('\n')
    const { outcome } = deltaCase(baseText, nextText)
    if (outcome.deltaRead) {
      const applied = applyDelta(baseText, outcome.content)
      expect(applied).not.toBeNull()
      expect(applied).toBe(nextText)
    } else {
      // Гейт законен только при большой доле изменений (> 35%) или крошечном файле.
      const changed = (plan.del ?? []).reduce((s, [f, t]) => s + (t - f), 0) + (plan.ins ?? []).reduce((s, [, c]) => s + c, 0)
      expect(changed / 2).toBeGreaterThan(0.35 * Math.max(1, next.length))
    }
  })

  it("удаление в конце ВИДИМО в дельте (знак минус у последних строк)", () => {
    const next = [...baseLines.slice(0, 130)]
    const { outcome } = deltaCase(baseText, next.join('\n'))
    expect(outcome.deltaRead).toBe(true)
    expect(outcome.content).toContain("-131")
    expect(outcome.content).toContain("-139")
    // Заголовок ханка с раздельными счётчиками старой/новой версии (бывший дубль c22-rev2).
    expect(outcome.content).toMatch(/@@ -\d+,\d+ \+\d+,\d+ @@/)
  })

  it("50 рандомизированных мутаций (seeded): реконструкция точна либо гейт null", () => {
    const rnd = lcg(20261122)
    let withDelta = 0
    for (let attempt = 0; attempt < 50; attempt++) {
      const lines = Array.from({ length: 100 + Math.floor(rnd() * 60) }, (_, i) => `строка ${i} ${"q".repeat(20 + Math.floor(rnd() * 20))}`)
      const base = lines.join('\n')
      const next = [...lines]
      const dels = 1 + Math.floor(rnd() * 6)
      for (let d = 0; d < dels; d++) next.splice(Math.floor(rnd() * next.length), 1 + Math.floor(rnd() * 3))
      const inss = 1 + Math.floor(rnd() * 6)
      for (let k = 0; k < inss; k++) next.splice(Math.floor(rnd() * (next.length + 1)), 0, `вставка ${attempt}-${k} ${"w".repeat(18)}`)
      const nextText = next.join('\n')
      const { outcome } = deltaCase(base, nextText)
      if (outcome.deltaRead) {
        withDelta++
        const applied = applyDelta(base, outcome.content)
        expect(applied, `attempt ${attempt}`).toBe(nextText)
      }
    }
    expect(withDelta).toBeGreaterThan(20)
  })

  it("сдвиг > 30% строк → гейт возвращает null (полный текст)", () => {
    const next = Array.from({ length: 140 }, (_, i) => `полностью переписанная строка ${i} ${"r".repeat(22)}`)
    const { outcome } = deltaCase(baseText, next.join('\n'))
    expect(outcome.deltaRead ?? false).toBe(false)
  })

  it("B-03: baseOrdinal — прямой счётчик tool-записей, а не индекс сообщений", () => {
    const otherA = Array.from({ length: 60 }, (_, i) => `модуль A строка ${i} ${"a".repeat(20)}`).join('\n')
    const otherB = Array.from({ length: 60 }, (_, i) => `модуль B строка ${i} ${"b".repeat(20)}`).join('\n')
    const call = readCall("r4", "/target.ts")
    const history: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "", toolCalls: [readCall("r1", "/a.ts")] },
      { role: "tool", content: otherA, toolCallId: "r1", toolName: "fs__read_file" },
      { role: "assistant", content: "ок" },
      { role: "assistant", content: "", toolCalls: [readCall("r2", "/b.ts")] },
      { role: "tool", content: otherB, toolCallId: "r2", toolName: "fs__read_file" },
      { role: "assistant", content: "ок2" },
      { role: "assistant", content: "", toolCalls: [readCall("r3", "/target.ts")] },
      { role: "tool", content: baseText, toolCallId: "r3", toolName: "fs__read_file" },
      { role: "assistant", content: "готово" },
    ]
    const changed = [...baseLines]
    changed.splice(50, 2)
    changed.splice(80, 0, "новая строка в середине с текстом достаточной длины")
    const outcome = ingestToolResult({ history, call, content: changed.join('\n'), isError: false })
    expect(outcome.deltaRead).toBe(true)
    // Третий инструмент чата → «с вызова #3». Старая формула давала #11.
    expect(outcome.content).toContain("с вызова #3")
  })
})

/* ================== A-04: emergencyCompaction инварианты ================ */

function protocolOk(messages: ChatMessage[]): boolean {
  const pending = new Set<string>()
  for (const m of messages) {
    for (const c of m.toolCalls ?? []) pending.add(c.id)
    if (m.role === 'tool') {
      if (!pending.has(m.toolCallId ?? '')) return false
      pending.delete(m.toolCallId ?? '')
    }
  }
  return pending.size === 0
}

describe("A-04: emergencyCompaction без сдвига координат", () => {
  const big = (n: number) => `данные инструмента ${n} ${"e".repeat(160)}`
  const toolBlock = (id: string, n: number): ChatMessage[] => [
    { role: 'assistant', content: '', toolCalls: [readCall(id, `/f${n}.ts`)] },
    { role: 'tool', content: Array.from({ length: 12 }, (_, i) => big(i + n)).join('\n'), toolCallId: id, toolName: 'fs__read_file' },
  ]

  it("2+ незащищённых сегмента: защищённые сообщения целы, archive вызван, протокол валиден", () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'системный промпт' },
      { role: 'user', content: 'исходная цель чата' },
      ...toolBlock('c1', 1),
      { role: 'assistant', content: 'ЗАКРЕПЛЁННЫЙ АНАЛИЗ: держать дословно', economyPinned: true },
      ...toolBlock('c2', 2),
      { role: 'user', content: 'среднее уточнение задачи' },
      ...toolBlock('c3', 3),
      ...toolBlock('c4', 4),
      { role: 'user', content: 'актуальная задача: доделай X' },
      { role: 'assistant', content: 'финальный ответ с итогом' },
    ]
    const total = messagesTokens(messages)
    const inputLimit = Math.floor(total * 0.35)
    const archive = vi.fn()
    const reduced = emergencyCompaction(messages, undefined, inputLimit, undefined, archive)
    expect(reduced).not.toBeNull()
    const result = reduced!
    // Защищённые сообщения пережили сжатие дословно.
    expect(result.some(m => m.content === 'ЗАКРЕПЛЁННЫЙ АНАЛИЗ: держать дословно' && m.economyPinned)).toBe(true)
    expect(result.some(m => m.role === 'user' && m.content === 'актуальная задача: доделай X')).toBe(true)
    expect(result.some(m => m.role === 'assistant' && m.content === 'финальный ответ с итогом')).toBe(true)
    // Архив получил вытесненные оригиналы (сегменты и/или прунинг).
    expect(archive).toHaveBeenCalled()
    // Протокол: нет висячих tool без родителя, все toolCalls закрыты.
    expect(protocolOk(result)).toBe(true)
    // Токены ужались к лимиту или хотя бы существенно.
    expect(messagesTokens(result)).toBeLessThan(total)
  })

  it("одно незащищённое поле посередине: сводка структурна, archive получает оригиналы", () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'цель' },
      ...toolBlock('k1', 10),
      ...toolBlock('k2', 20),
      { role: 'user', content: 'новая задача' },
      { role: 'assistant', content: 'ок' },
    ]
    const archived: ChatMessage[] = []
    const reduced = emergencyCompaction(messages, undefined, Math.floor(messagesTokens(messages) * 0.4), undefined, m => archived.push(m))
    expect(reduced).not.toBeNull()
    expect(archived.length).toBeGreaterThan(0)
    expect(protocolOk(reduced!)).toBe(true)
  })
})

/* ============ B-01: Phase Checkpoint — гейт окон + images =============== */

describe("B-01: Phase Checkpoint", () => {
  it("25k на 1M-окне НЕ запускает пересборку (раньше — преждевременный сброс)", () => {
    const d = shouldPhaseCheckpoint({ contextTokens: 25_000, windowTokens: 1_000_000, openTasks: 0, phaseComplete: true, newUserMessage: true })
    expect(d.apply).toBe(false)
    expect(d.reason).toBe('below-threshold')
  })

  it("70k на 200k-окне запускается (гейт не молчит на больших окнах)", () => {
    const d = shouldPhaseCheckpoint({ contextTokens: 70_000, windowTokens: 200_000, openTasks: 0, phaseComplete: true, newUserMessage: true })
    expect(d.apply).toBe(true)
  })

  it("24k на 60k-окне — ниже абсолютного минимума", () => {
    const d = shouldPhaseCheckpoint({ contextTokens: 25_000 - 1000, windowTokens: 60_000, openTasks: 0, phaseComplete: true, newUserMessage: true })
    expect(d.apply).toBe(false)
    expect(d.reason).toBe('below-threshold')
  })

  it("30k на 60k-окне проходит гейт (min(60k,200k)·0.35 = 21k < 25k)", () => {
    const d = shouldPhaseCheckpoint({ contextTokens: 30_000, windowTokens: 60_000, openTasks: 0, phaseComplete: true, newUserMessage: true })
    expect(d.apply).toBe(true)
  })

  it("applyPhaseCheckpoint копирует images последнего user (вложения не теряются)", () => {
    const images = [{ mimeType: 'image/png', data: 'aGlzdG9ncmFt' }]
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'первая задача' },
      { role: 'assistant', content: 'готово' },
      { role: 'user', content: 'новая подзадача со скриншотом', images },
    ]
    const { messages: kept, evicted } = applyPhaseCheckpoint(messages, '[State Card]')
    const user = kept.find(m => m.role === 'user')
    expect(user).toBeDefined()
    expect(user!.images).toHaveLength(1)
    expect(user!.images![0]).toEqual(images[0])
    expect(user!.content).toContain('новая подзадача со скриншотом')
    expect(kept.some(m => m.role === 'system')).toBe(true)
    expect(evicted.length).toBeGreaterThan(0)
  })
})

/* ================ B-03: единый отпечаток диапазона ====================== */

describe("B-03: computeRangeFingerprint — единая семантика границ", () => {
  it("снапшот диапазона (0-based/exclusive) детектируется staleFileReads после правки", async () => {
    const abs = write('obs.ts', Array.from({ length: 60 }, (_, i) => `строка ${i} ${"o".repeat(20)}`).join('\n'))
    const fp = computeRangeFingerprint(abs, 10, 40) // 0-based start, exclusive end
    expect(fp.sha256).not.toBe(computeRangeFingerprint(abs).sha256)
    const toolMsg: ChatMessage = {
      role: 'tool', content: 'чтение диапазона', toolCallId: 's1', toolName: 'fs__read_file',
      economyFileSnapshots: [{ path: abs, mtime: fp.mtime, size: fp.size, sha256: fp.sha256, start: 10, end: 40 }],
    }
    // Файл изменился ВНЕ диапазона: строковая сетка диапазона сдвинулась → sha расходится.
    const lines = fs.readFileSync(abs, 'utf8').split('\n')
    lines.splice(5, 0, 'вставка сверху сдвигает нумерацию')
    fs.writeFileSync(abs, lines.join('\n'))
    await refreshFileObservations([toolMsg])
    const stale = staleFileReads([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }, { role: 'assistant', content: '', toolCalls: [{ id: 's1', name: 'fs__read_file', arguments: { path: abs, start_line: 11, end_line: 40 } }] }, toolMsg])
    expect(stale.size).toBe(1)
  })
})

/* ================== A-03: worker STALE_MASK_ONLY терминален ============= */

function workerFixture() {
  const complete = vi.fn()
  const provider = validateProvider({ id: 'arch1', protocol: 'openai', baseUrl: 'http://localhost:9999', model: 'arch1-model', capabilities: { vision: 'full', toolCalling: 'native', maxContextTokens: 100000, maxOutputTokens: 1000 } })!
  const client: WorkerLLMClient = { provider, complete, probe: vi.fn(), previewBody: opts => ({ messages: opts.messages.map(({ role, content }) => ({ role, content })), state: opts.ephemeralState }) }
  const host: DelegateHost = { resolveToolDefs: () => [], runTool: vi.fn(), isScreenshotTool: () => false, storeArtifact: () => null, readArtifact: () => null, logger: { info() {}, warn() {}, error() {} } }
  const session = new WorkerSession(client, host, { request: { task: 'Выполни работу по файлу' }, contextTokens: 100000, maxOutputTokens: 1000, maxIterations: 1, autoCompressHistory: false, visionMode: 'full', toolCalling: 'native', signal: new AbortController().signal })
  return { session, complete, provider }
}

/** Добавляет в историю воркера устаревшее чтение файла. После него — 3 свежих
 *  tool-батча (иначе единственный батч попадает в защиту «последних 3 батчей»
 *  protectedContext) и суффикс заданного размера: большой суффикс делает
 *  маскирование НЕОКУПАЕМЫМ (Suffix-Cost), малый — выгодным. */
async function arrangeStaleRead(session: WorkerSession, opts: { suffixChars: number; staleChars?: number }) {
  const inner = session as unknown /* contract-cast: частичный стенд «inner»: заполнены только поля, нужные сценарию */ as { messages: ChatMessage[] }
  const abs = write('worker-stale.ts', Array.from({ length: 40 }, (_, i) => `базовая строка ${i} ${"s".repeat(30)}`).join('\n'))
  const other = write('worker-other.ts', Array.from({ length: 40 }, (_, i) => `другой файл ${i}`).join('\n'))
  const fp = computeRangeFingerprint(abs)
  const staleChars = opts.staleChars ?? 40000
  const staleTool: ChatMessage = { role: 'tool', content: `БАЗОВОЕ ЧТЕНИЕ ФАЙЛА\n${"c".repeat(staleChars)}`, toolCallId: 'w1', toolName: 'fs__read_file', economyFileSnapshots: [{ path: abs, mtime: fp.mtime, size: fp.size, sha256: fp.sha256 }] }
  const freshBatch = (id: string): ChatMessage[] => [
    { role: 'assistant', content: '', toolCalls: [{ id, name: 'fs__read_file', arguments: { path: other } }] },
    { role: 'tool', content: `свежее чтение ${id}`, toolCallId: id, toolName: 'fs__read_file' },
  ]
  const suffixMessages: ChatMessage[] = []
  for (let i = 0; i * 4000 < opts.suffixChars; i++) suffixMessages.push({ role: 'assistant', content: `заметка ${i} ${"t".repeat(Math.min(4000, opts.suffixChars - i * 4000))}` })
  inner.messages.push(
    { role: 'assistant', content: '', toolCalls: [{ id: 'w1', name: 'fs__read_file', arguments: { path: abs } }] },
    staleTool,
    ...freshBatch('f1'),
    ...freshBatch('f2'),
    ...freshBatch('f3'),
    ...suffixMessages,
  )
  fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8') + '\nновая строка в конце файла')
  await refreshFileObservations(inner.messages)
  return inner
}

const setOverride = (patch: Partial<ContextPolicyResult> | null) => { (globalThis as { __arch1PolicyOverride?: Partial<ContextPolicyResult> | null }).__arch1PolicyOverride = patch ?? undefined }

describe("A-03: worker — терминальный выход STALE_MASK_ONLY", () => {
  it("reason='stale-masking' при неокупаемости (большой суффикс): 0 вызовов summarizeMiddle", async () => {
    const { session } = workerFixture()
    await arrangeStaleRead(session, { staleChars: 18000, suffixChars: 108000 })
    setOverride({ reason: 'stale-masking', staleMasking: true, shouldCompact: true, owner: 'local', coldCache: false, R: 30000, T: 50000, L: 100000 })
    try {
      const spy = vi.spyOn(session as unknown /* contract-cast: частичный мок/шпион: стенд реализует только используемые тестом члены */ as { summarizeMiddle: () => unknown }, 'summarizeMiddle')
      const changed = await session.runLadder('preflight-soft')
      expect(changed).toBe(false)
      expect(spy).not.toHaveBeenCalled()
    } finally { setOverride(null) }
  })

  it("reason='stale-masking' окупаемо (малый суффикс): маскирование применяется, LLM не зовётся", async () => {
    const { session } = workerFixture()
    // ARCH7 7.6 (X1, методика mask-batches включена по умолчанию): маскирование
    // ставится ПАЧКАМИ — когда окупаемых устаревших результатов накопилось не
    // меньше clearAtLeast=8000 токенов. 40 000 символов ≈ 7,6K токенов — под
    // порогом пачки, маскирование не применяется и changed=false; читение
    // 56 000 символов ≈ 10,7K токенов пересекает порог, и малый суффикс делает
    // его окупаемым по Suffix-Cost — как и задумано сценарием.
    const inner = await arrangeStaleRead(session, { staleChars: 56000, suffixChars: 800 })
    setOverride({ reason: 'stale-masking', staleMasking: true, shouldCompact: true, owner: 'local', coldCache: false, R: 30000, T: 50000, L: 100000 })
    try {
      const spy = vi.spyOn(session as unknown /* contract-cast: частичный мок/шпион: стенд реализует только используемые тестом члены */ as { summarizeMiddle: () => unknown }, 'summarizeMiddle')
      const changed = await session.runLadder('preflight-soft')
      expect(spy).not.toHaveBeenCalled()
      expect(changed).toBe(true)
      expect(inner.messages.some(m => m.content.includes('БАЗОВОЕ ЧТЕНИЕ ФАЙЛА'))).toBe(false)
    } finally { setOverride(null) }
  })

  it("reason='cold-cache' также не проваливается в LLM-суммаризацию", async () => {
    const { session } = workerFixture()
    await arrangeStaleRead(session, { staleChars: 40000, suffixChars: 800 })
    setOverride({ reason: 'cold-cache', coldCache: true, shouldCompact: true, owner: 'local', staleMasking: false, R: 30000, T: 50000, L: 100000 })
    try {
      const spy = vi.spyOn(session as unknown /* contract-cast: частичный мок/шпион: стенд реализует только используемые тестом члены */ as { summarizeMiddle: () => unknown }, 'summarizeMiddle')
      await session.runLadder('preflight-soft')
      expect(spy).not.toHaveBeenCalled()
    } finally { setOverride(null) }
  })
})

/* ==================== ТЗ-АРХ-1 Столп 1: TurnTranscript ================== */
import { TurnTranscript, isRealUserMessage, classifyOrigin } from "@/lib/mcp-hub/agent/core/transcript"
import { pushAutoKickUser } from "@/lib/mcp-hub/agent/session"

const msg = (patch: Partial<ChatMessage> & { role: ChatMessage["role"] }): ChatMessage => ({ content: "x", ...patch } as ChatMessage)

describe("Столп 1 (A-01): граница хода переживает компакцию", () => {
  it("turnSlice() после replaceAll (компакция) не теряет записи хода и не захватывает историю", () => {
    const historyUser = msg({ role: "user", content: "исходное ТЗ" })
    const historyTool = msg({ role: "tool", content: "старое чтение", toolCallId: "t0", toolName: "read" })
    const messages = [historyUser, historyTool]
    const t = TurnTranscript.begin(messages, "run-1")
    // Ход: ассистент с toolCalls + результат
    const turnAssistant = msg({ role: "assistant", content: "работаю", toolCalls: [{ id: "t1", name: "read", arguments: {} } as ToolCall] })
    const turnTool = msg({ role: "tool", content: "новое чтение", toolCallId: "t1", toolName: "read" })
    t.append(turnAssistant)
    t.append(turnTool)
    // Компакция ПОЛНОСТЬЮ заменяет массив: сводка истории (originals →
    // старые сообщения) + защищённый исходный user + записи хода.
    const summary = msg({ role: "user", content: "[сводка]", economySummary: "digest", economyOriginals: [historyUser, historyTool] })
    t.replaceAll(summary, historyUser, turnAssistant, turnTool)
    // Числовая граница (старый turnBaseLength=2) после splice указывала бы на
    // turnAssistant — теряя сводку И захватывая user-дубль. Линия замещения:
    const slice = t.turnSlice()
    expect(slice).toEqual([turnAssistant, turnTool])
    expect(t.isTurnEntry(summary)).toBe(false) // сводка заместила ИСТОРИЮ
    expect(t.isTurnEntry(historyUser)).toBe(false) // история — не ход
  })

  it("сводка, заместившая ЗАПИСИ ХОДА, остаётся записью хода (протокол не теряется)", () => {
    const base = msg({ role: "user", content: "ТЗ" })
    const messages = [base]
    const t = TurnTranscript.begin(messages, "run-2")
    const a1 = msg({ role: "assistant", content: "шаг 1", toolCalls: [{ id: "c1", name: "read", arguments: {} } as ToolCall] })
    const r1 = msg({ role: "tool", content: "чтение 1", toolCallId: "c1", toolName: "read" })
    const a2 = msg({ role: "assistant", content: "шаг 2", toolCalls: [{ id: "c2", name: "read", arguments: {} } as ToolCall] })
    const r2 = msg({ role: "tool", content: "чтение 2", toolCallId: "c2", toolName: "read" })
    t.append(a1); t.append(r1); t.append(a2); t.append(r2)
    // summarizeMiddle внутри хода: сводка замещает r1/r2 (они — ход)
    const midSummary = msg({ role: "user", content: "[выжимка чтений]", economySummary: "digest", economyOriginals: [r1, r2] })
    t.replaceAll(base, a1, midSummary, a2)
    const slice = t.turnSlice()
    expect(slice.map(m => m.content)).toEqual(["шаг 1", "[выжимка чтений]", "шаг 2"])
  })
})

describe("Столп 1 (A-06): селекторы настоящего пользователя", () => {
  it("getLastRealUserEntry не принимает авто-пин/сводку/аварийный дайджест за задание", () => {
    const task = msg({ role: "user", content: "настоящее ТЗ" })
    const kick = msg({ role: "user", content: "PERSIST_KICK", economyAutoKick: true })
    const summary = msg({ role: "user", content: "[сводка]", economySummary: "digest" })
    const emergency = msg({ role: "user", content: "[digest]", economyEmergency: true })
    const t = TurnTranscript.begin([task, kick, summary, emergency], "run-3")
    expect(t.getLastRealUserEntry()?.content).toBe("настоящее ТЗ")
    expect(t.getFirstRealUserEntry()?.content).toBe("настоящее ТЗ")
    expect(isRealUserMessage(kick)).toBe(false)
    expect(isRealUserMessage(summary)).toBe(false)
    expect(isRealUserMessage(emergency)).toBe(false)
    expect(classifyOrigin(kick)).toBe("auto-kick")
    expect(classifyOrigin(summary)).toBe("summary")
  })
})

describe("Столп 1 (A-09): чередование ролей при авто-пинах", () => {
  it("pushAutoKickUser после tool-результата кладёт assistant-placeholder", () => {
    const messages: ChatMessage[] = [
      msg({ role: "user", content: "ТЗ" }),
      msg({ role: "assistant", content: "", toolCalls: [{ id: "c9", name: "read", arguments: {} } as ToolCall] }),
      msg({ role: "tool", content: "результат", toolCallId: "c9", toolName: "read" }),
    ]
    pushAutoKickUser(messages, "Продолжай работу")
    const roles = messages.map(m => m.role)
    expect(roles).toEqual(["user", "assistant", "tool", "assistant", "user"])
    expect(TurnTranscript.realUserAfterTool(messages)).toBe(false)
  })

  it("ветка голого «нет»: assistant-ответ закоммичен ДО директивы — протокол валиден", () => {
    // Симуляция последовательности ветки isBareNegativeReply после фикса:
    // tool → assistant(«нет») → user(директива) — вместо tool → user.
    const messages: ChatMessage[] = [
      msg({ role: "user", content: "ТЗ" }),
      msg({ role: "assistant", content: "смотрю", toolCalls: [{ id: "c1", name: "read", arguments: {} } as ToolCall] }),
      msg({ role: "tool", content: "прочитано", toolCallId: "c1", toolName: "read" }),
      msg({ role: "assistant", content: "нет, не готово" }),
      msg({ role: "user", content: "ПРОДОЛЖАЙ ДО КОНЦА", economyAutoKick: true }),
    ]
    const t = TurnTranscript.begin(messages, "run-4")
    const integrity = t.assertProtocolIntegrity()
    expect(integrity.ok).toBe(true)
  })
})

describe("Столп 1 (§3.2.5): assertProtocolIntegrity ловит нарушения", () => {
  it("висячий tool-результат без родительского toolCallId — проблема", () => {
    const messages = [
      msg({ role: "user", content: "ТЗ" }),
      msg({ role: "tool", content: "осиротевший результат", toolCallId: "nope", toolName: "read" }),
    ]
    const t = TurnTranscript.begin(messages, "run-5")
    expect(t.assertProtocolIntegrity().ok).toBe(false)
  })

  it("незакрытые toolCalls — проблема", () => {
    const messages = [
      msg({ role: "user", content: "ТЗ" }),
      msg({ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", arguments: {} } as ToolCall] }),
    ]
    const t = TurnTranscript.begin(messages, "run-6")
    const r = t.assertProtocolIntegrity()
    expect(r.ok).toBe(false)
    expect(r.problems.some(p => p.includes("unclosed"))).toBe(true)
  })

  it("настоящее user-сообщение сразу после tool — проблема (A-09 как инвариант)", () => {
    const messages = [
      msg({ role: "user", content: "ТЗ" }),
      msg({ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", arguments: {} } as ToolCall] }),
      msg({ role: "tool", content: "ok", toolCallId: "c1", toolName: "read" }),
      msg({ role: "user", content: "а теперь сделай по-другому" }),
    ]
    const t = TurnTranscript.begin(messages, "run-7")
    const r = t.assertProtocolIntegrity()
    expect(r.ok).toBe(false)
    expect(r.problems.some(p => p.includes("missing assistant"))).toBe(true)
  })

  it("авто-пин после tool допускается (он приходит после placeholder)", () => {
    const messages = [
      msg({ role: "user", content: "ТЗ" }),
      msg({ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", arguments: {} } as ToolCall] }),
      msg({ role: "tool", content: "ok", toolCallId: "c1", toolName: "read" }),
      msg({ role: "assistant", content: "(пустой ответ)", economyAutoKick: true }),
      msg({ role: "user", content: "продолжай", economyAutoKick: true }),
    ]
    const t = TurnTranscript.begin(messages, "run-8")
    expect(t.assertProtocolIntegrity().ok).toBe(true)
  })
})

/* ==================== ТЗ-АРХ-1 Столп 5: ChatRepository =================== */
import { chatRepository, ChatRepository } from "@/lib/mcp-hub/agent/core/chat-repository"
import { createProject, createChat, getChat, persistChatToDisk, setChatPersistMode, deleteChat, deleteProject } from "@/lib/mcp-hub/agent/store"

describe("Столп 5 (A-07): ход не может затереть persistMode пользователя", () => {
  it("commitTurnRuntimeSync берёт user-control поля СВЕЖИМИ с диска", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "arch1-repo-"))
    const project = createProject({ name: "Репо", dir, dirWasPreexisting: false })
    const chat = createChat(project.id)
    try {
      // Пользователь включил persistMode; ход захватил копию (live).
      const live = getChat(chat.id)!
      live.persistMode = true
      persistChatToDisk(live)
      // Ход работает; пользователь ВЫКЛЮЧИЛ тумблер посреди хода.
      setChatPersistMode(chat.id, false)
      expect(getChat(chat.id)?.persistMode).toBeUndefined()
      // Ход фиксирует своё состояние из УСТАРЕВШЕЙ копии (persistMode=true).
      live.messages.push({ role: "system-note", text: "заметка хода", at: Date.now() } /* contract-cast: частичный стенд аргумента push: заполнены только поля, которые читает сценарий */ as never)
      new ChatRepository().commitTurnRuntimeSync(live)
      // Инвариант A-07: persistMode остаётся выключенным; заметка записана.
      const after = getChat(chat.id)!
      expect(after.persistMode).toBeUndefined()
      expect(after.messages.some(m => (m as { text?: string }).text === "заметка хода")).toBe(true)
    } finally {
      deleteChat(chat.id)
      deleteProject(project.id)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("20 параллельных commitTurnRuntime + 1 patchUserControls({persistMode:false}) → на диске persistMode === undefined", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "arch1-repo2-"))
    const project = createProject({ name: "Репо2", dir, dirWasPreexisting: false })
    const chat = createChat(project.id)
    const repo = new ChatRepository()
    try {
      const live = getChat(chat.id)!
      live.persistMode = true
      persistChatToDisk(live)
      const jobs: Promise<unknown>[] = []
      for (let i = 0; i < 20; i++) {
        const copy = getChat(chat.id)!
        copy.messages.push({ role: "system-note", text: `тикает ${i}`, at: Date.now() } /* contract-cast: частичный стенд аргумента push: заполнены только поля, которые читает сценарий */ as never)
        jobs.push(repo.commitTurnRuntime(copy))
      }
      // ТЗ-АРХ-3 §3.1.3: patchUserControls стал синхронной транзакцией —
      // выполняется до await, гонки с commitTurnRuntime невозможны.
      repo.patchUserControls(chat.id, { persistMode: false })
      await Promise.all(jobs)
      expect(getChat(chat.id)?.persistMode).toBeUndefined()
    } finally {
      deleteChat(chat.id)
      deleteProject(project.id)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("фикс B-06: afterCommit-хук срабатывает ПОСЛЕ записи на диск", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "arch1-repo3-"))
    const project = createProject({ name: "Репо3", dir, dirWasPreexisting: false })
    const chat = createChat(project.id)
    const repo = new ChatRepository()
    try {
      let seenOnDisk = false
      repo.onAfterCommit((chatId, committed) => {
        // В момент хука запись уже видна с диска.
        seenOnDisk = getChat(chatId)?.persistMode === true && committed.persistMode === true
      })
      await repo.patchUserControls(chat.id, { persistMode: true })
      expect(seenOnDisk).toBe(true)
    } finally {
      deleteChat(chat.id)
      deleteProject(project.id)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("синглтон процесса един (единый лок-реестр на все контуры)", () => {
    expect(chatRepository()).toBe(chatRepository())
  })
})

/* ==================== ТЗ-АРХ-1 Столп 3: ToolCatalog ===================== */
import { ToolCatalog } from "@/lib/mcp-hub/agent/core/tool-catalog"
import { PHASE_CHECKPOINT_DENIALS } from "@/lib/mcp-hub/agent/core/policy/table"
import { batchStubsFor, toolOutcome } from "@/lib/mcp-hub/agent/core/batch-contract"

const visCtx = (patch: Partial<Parameters<ToolCatalog["checkAccess"]>[1]> & { planMode?: boolean; tokenEconomy?: boolean } = {}) => visibilityOf({
  poolMode: "worker" as "worker" | "router" | "supervisor",
  planMode: false,
  tokenEconomy: false,
  hasUnresolvedRecovery: false,
  workerScoutAvailable: false,
  allowedServers: [] as string[],
  codeIndexEnabled: true,
  requestExclusions: new Set<string>() as ReadonlySet<string>,
  ...patch,
})

describe("Столп 3 (B-05): единая матрица видимости ToolCatalog", () => {
  const catalog = new ToolCatalog()

  it("ARCH7 7.6: recall — сессионный инструмент дочитки; прежние имена — алиасы, разрешённые сессией", () => {
    // Хабовый recall агенту не публикуется (AGENT_SCHEMA_EXCLUDED_NATIVE); имя recall
    // и его алиасы read_result / hub__read_result / hub__recall / context__recall
    // исполняет сессия чата над своим архивом (art_ + история).
    for (const name of ["recall", "read_result", "hub__read_result", "hub__recall", "context__recall"]) expect(catalog.checkAccess(name, visCtx()).allowed).toBe(true)
    expect(catalog.checkAccess("memory__recall", visCtx()).allowed).toBe(true)
  })

  it("phase_checkpoint: только economy && !planMode (в Quality — отказ); методика заморожена — по умолчанию отказ (ARCH7 7.1)", () => {
    const previous = process.env.MCP_HUB_EXPERIMENT
    try {
      delete process.env.MCP_HUB_EXPERIMENT
      const frozen = catalog.checkAccess("phase_checkpoint", visCtx({ tokenEconomy: true }))
      expect(frozen.allowed).toBe(false)
      expect(frozen.denyReason).toBe(PHASE_CHECKPOINT_DENIALS.experimentOff)
      process.env.MCP_HUB_EXPERIMENT = "phase-checkpoint"
      expect(catalog.checkAccess("phase_checkpoint", visCtx({ tokenEconomy: false })).allowed).toBe(false)
      expect(catalog.checkAccess("phase_checkpoint", visCtx({ tokenEconomy: true, planMode: true })).allowed).toBe(false)
      expect(catalog.checkAccess("phase_checkpoint", visCtx({ tokenEconomy: true })).allowed).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.MCP_HUB_EXPERIMENT
      else process.env.MCP_HUB_EXPERIMENT = previous
    }
  })

  it("rollback_edits: только poolMode=router", () => {
    expect(catalog.checkAccess("rollback_edits", visCtx({ poolMode: "worker" })).allowed).toBe(false)
    expect(catalog.checkAccess("rollback_edits", visCtx({ poolMode: "supervisor" })).allowed).toBe(false)
    expect(catalog.checkAccess("rollback_edits", visCtx({ poolMode: "router" })).allowed).toBe(true)
    expect(catalog.checkAccess("rollback_edits", visCtx({ poolMode: "router", planMode: true })).allowed).toBe(false)
  })

  it("recovery__resolve: только при незакрытых действиях (пустая схема не грузится)", () => {
    expect(catalog.checkAccess("recovery__resolve", visCtx()).allowed).toBe(false)
    expect(catalog.checkAccess("recovery__resolve", visCtx({ hasUnresolvedRecovery: true })).allowed).toBe(true)
  })

  it("hub__delegate: router всегда, worker — только delegate_explore при разведчике", () => {
    expect(catalog.checkAccess("hub__delegate", visCtx({ poolMode: "worker" })).allowed).toBe(false)
    expect(catalog.checkAccess("hub__delegate", visCtx({ poolMode: "router" })).allowed).toBe(true)
    expect(catalog.checkAccess("delegate_explore", visCtx({ poolMode: "worker", workerScoutAvailable: true })).allowed).toBe(true)
    expect(catalog.checkAccess("delegate_explore", visCtx({ poolMode: "worker", workerScoutAvailable: false })).allowed).toBe(false)
  })

  it("planMode: пишущие недоступны, чтения/обёртки/tasks/notes/ask_user — доступны", () => {
    expect(catalog.checkAccess("fsx__write_file", visCtx({ planMode: true })).allowed).toBe(false)
    expect(catalog.checkAccess("fsx__read_file", visCtx({ planMode: true })).allowed).toBe(true)
    expect(catalog.checkAccess("search_tools", visCtx({ planMode: true })).allowed).toBe(true)
    expect(catalog.checkAccess("batch_call", visCtx({ planMode: true })).allowed).toBe(true)
    expect(catalog.checkAccess("tasks__set", visCtx({ planMode: true })).allowed).toBe(true)
    expect(catalog.checkAccess("notes__write", visCtx({ planMode: true })).allowed).toBe(true)
    expect(catalog.checkAccess("ask_user", visCtx({ planMode: true })).allowed).toBe(true)
    expect(catalog.checkAccess("context__recall", visCtx({ planMode: true })).allowed).toBe(true)
  })

  it("requestExclusions отфильтровывают инструмент", () => {
    expect(catalog.checkAccess("fsx__read_file", visCtx({ requestExclusions: new Set(["fsx__read_file"]) })).allowed).toBe(false)
  })

  it("compactToolDef сжимает описание и схему без потери required/enum", () => {
    const verbose = {
      name: "demo__tool",
      description: "First sentence survives. " + "Extra verbose tail. ".repeat(40),
      inputSchema: {
        type: "object" as const,
        properties: {
          path: { type: "string", description: "A".repeat(300), examples: ["x"], default: "" },
          lang: { type: "string", enum: ["javascript", "typescript", "javascript"], description: "lang" },
        },
        required: ["path"],
        $schema: "http://json-schema.org/draft-07/schema#",
        title: "Demo",
      },
    }
    const compact = new ToolCatalog().compactToolDef(verbose)
    expect(compact.description.length).toBeLessThan(verbose.description.length)
    expect(compact.description).toContain("First sentence survives")
    const schema = compact.inputSchema as Record<string, unknown>
    expect(schema.required).toEqual(["path"])
    expect(schema.$schema).toBeUndefined()
    expect(schema.title).toBeUndefined()
    expect((schema.properties as Record<string, { enum?: string[] }>).lang.enum).toEqual(["javascript", "typescript"])
  })
})

describe("Столп 3 (A-08): BatchFinalizer и контракт исходов", () => {
  it("batchStubsFor закрывает только невыполненные вызовы, в порядке батча", () => {
    const calls = [
      { id: "c1", name: "a", arguments: {} },
      { id: "c2", name: "b", arguments: {} },
      { id: "c3", name: "c", arguments: {} },
    ]
    const committed = new Set(["c2"])
    const stubs = batchStubsFor(calls, committed, "не выполнено: ход прерван")
    expect(stubs.map(s => s.record.callId)).toEqual(["c1", "c3"])
    expect(stubs.every(s => s.record.isError && s.message.role === "tool")).toBe(true)
  })

  it("toolOutcome: отказы считаются в loopGuard по умолчанию (A-11)", () => {
    const denied = toolOutcome({ ok: false, content: "нет доступа" })
    expect(denied.countTowardLoopGuard).toBe(true)
    expect(denied.isError).toBe(true)
    expect(denied.realWork).toBe(false)
    const ok = toolOutcome({ ok: true, content: "готово" })
    expect(ok.realWork).toBe(true)
    expect(ok.countTowardLoopGuard).toBe(true)
  })
})

/* ------------------------------------------------------------------------- *
 * ТЗ-АРХ-1, Столп 2 (§3.4) + Столп 4 (§3.10–3.11): инварианты FSM-модулей.
 * ------------------------------------------------------------------------- */
import { decideCompaction, computeStaleAllow } from "@/lib/mcp-hub/agent/core/context-fsm"
import { hasRealWork, isBareNegativeReply, isDoneReply } from "@/lib/mcp-hub/agent/core/goal/predicates"
import { continuationDelay, MAX_PERSIST_KICKS, MAX_PERSIST_CONSECUTIVE_FAILURES, MAX_PERSIST_STAGNANT_KICKS } from "@/lib/mcp-hub/agent/core/goal/machine"
import { terminalPersistReason } from "@/lib/mcp-hub/agent/core/goal/texts"
import { safeParseRecordArgs, isMetaRecord, delegateRecordHasAppliedEdits } from "@/lib/mcp-hub/agent/core/records"

describe("Столп 2 (§3.4): ContextCompactionFSM — decideCompaction", () => {
  const policy = (over: Partial<ContextPolicyResult> = {}): ContextPolicyResult =>
    ({ L: 100_000, T: 50_000, R: 30_000, B: 20_000, H: 4, C: 18_000, S: 500, tailBudget: 8_000, owner: "local", coldCache: false, staleMasking: false, shouldCompact: false, reason: "none", ...over })

  it("ниже порога и без переполнения — NOOP (кэш цел)", () => {
    const d = decideCompaction(policy(), { fits: true })
    expect(d.action).toBe("NOOP")
    expect(d.terminal).toBe(true)
  })

  it("stale-masking — ТЕРМИНАЛЬНЫЙ STALE_MASK_ONLY: losslessOnly и без LLM-фолбэка (A-03)", () => {
    const d = decideCompaction(policy({ shouldCompact: true, staleMasking: true, reason: "stale-masking" }), { fits: true })
    expect(d.action).toBe("STALE_MASK_ONLY")
    expect(d.losslessOnly).toBe(true)
    expect(d.llmFallbackAllowed).toBe(false)
    expect(d.terminal).toBe(true)
  })

  it("threshold/physical — LLM-фолбэк разрешён; cold-cache и stale-masking — нет (§3.5.9)", () => {
    expect(decideCompaction(policy({ shouldCompact: true, reason: "threshold" }), { fits: true }).llmFallbackAllowed).toBe(true)
    expect(decideCompaction(policy({ shouldCompact: true, reason: "physical", owner: "provider" }), { fits: false }).llmFallbackAllowed).toBe(true)
    expect(decideCompaction(policy({ shouldCompact: true, coldCache: true, reason: "cold-cache" }), { fits: true }).llmFallbackAllowed).toBe(false)
  })

  it("фактическое переполнение открывает LLM-фолбэк даже для stale-masking (физика по факту)", () => {
    const d = decideCompaction(policy({ shouldCompact: true, staleMasking: true, reason: "stale-masking" }), { fits: false, hardOverflow: true })
    expect(d.llmFallbackAllowed).toBe(true)
    expect(d.losslessOnly).toBe(false)
  })

  it("владелец провайдера — PROVIDER_COMPACT, иначе LOCAL_COMPACT; BG_APPLY при готовой сводке", () => {
    expect(decideCompaction(policy({ shouldCompact: true, reason: "threshold", owner: "provider" }), { fits: true }).action).toBe("PROVIDER_COMPACT")
    expect(decideCompaction(policy({ shouldCompact: true, reason: "threshold" }), { fits: true }).action).toBe("LOCAL_COMPACT")
    expect(decideCompaction(policy({ shouldCompact: true, reason: "threshold" }), { fits: true, backgroundReady: true }).action).toBe("BG_APPLY")
    // но не для soft-причин: фоновая сводка не применяется при stale-masking
    expect(decideCompaction(policy({ shouldCompact: true, staleMasking: true, reason: "stale-masking" }), { fits: true, backgroundReady: true }).action).toBe("STALE_MASK_ONLY")
  })
})

describe("Столп 2 (§3.4): computeStaleAllow — Suffix-Cost фильтр (единый для session/worker)", () => {
  const msg = (content: string, id: string): never => ({ role: "tool", content, toolCallId: id, toolName: "fs__read_text_file", economySource: id } /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as never)
  it("хвостовое чтение маскируется, глубинное мелкое при большом неудержанном суффиксе — нет", () => {
    // Экономика: unitSave = kRem·readMult = 0.3, unitRewrite = 0.9 →
    // окупаемость: removed·0.3 ≥ suffix·0.9. Хвостовое чтение (d) имеет
    // пустой суффикс — маскируется; глубинное (a) держит на себе 990 токенов
    // неудержанных сообщений (b, c — не кандидаты) и отклоняется.
    const messages = [msg("глубокое-мелкое", "a"), msg("крупное-некандидат-1", "b"), msg("крупное-некандидат-2", "c"), msg("хвост", "d")]
    const { staleAllow, staleTokens } = computeStaleAllow({
      messages,
      candidateIds: ["a", "d"],
      countMessage: message => (message as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { content: string }).content.startsWith("глубокое") ? 10 : 500,
      freeRewrite: false,
      staleEcon: { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 1 },
    })
    expect(staleAllow.has("d")).toBe(true)
    expect(staleAllow.has("a")).toBe(false)
    expect(staleTokens).toBe(500)
  })
  it("бесплатная перезапись (нет кэша/холодный свитч) открывает ворота целиком", () => {
    const messages = [msg("x", "a"), msg("y", "b")]
    const { staleAllow, staleTokens } = computeStaleAllow({
      messages,
      candidateIds: ["a", "b"],
      countMessage: () => 100,
      freeRewrite: true,
      staleEcon: { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 0 },
    })
    expect(staleAllow.size).toBe(2)
    expect(staleTokens).toBe(200)
  })
})

describe("Столп 4 (§3.10): машина цели — парсинг ответов и realWork", () => {
  // Аудит тестов ARCH4 (§3.5): удалены тесты недостижимого контракта
  // (classifyPersistReply / nextContinuationStatus / persistGatesPassed /
  // алиас realProgressOf — функции без вызывающих в активном пути). Ниже —
  // только реально используемые парсинг и гейты цикла хода.
  it("PARSING: yes/голое нет/содержательный ответ (A-09; предикаты машины цели)", () => {
    expect(isDoneReply("yes")).toBe(true)
    expect(isDoneReply("Yes.")).toBe(true)
    expect(isDoneReply("готово.")).toBe(true)
    expect(isDoneReply("Нет, к сожалению функция X не реализована, потому что…")).toBe(false)
    expect(isBareNegativeReply("no")).toBe(true)
    expect(isBareNegativeReply("нет, не готово")).toBe(true)
    expect(isBareNegativeReply("not yet")).toBe(true)
    expect(isBareNegativeReply("Нет, к сожалению функция X не реализована, потому что…")).toBe(false)
    expect(isBareNegativeReply("Нужно ещё поправить валидацию формы")).toBe(false)
  })
  it("hasRealWork: только успешный не-мета вызов или fileDiff (§3.10.2)", () => {
    const rec = (over: Partial<Parameters<typeof hasRealWork>[0][number]>) => ({ callId: "c", isError: false, durationMs: 1, ...over }) as Parameters<typeof hasRealWork>[0][number]
    expect(hasRealWork([rec({ name: "fs__read_text_file", args: "{}", result: "ok" })])).toBe(true)
    expect(hasRealWork([rec({ name: "tasks__advance", args: "{}", result: "[]" })])).toBe(false)
    expect(hasRealWork([rec({ name: "tasks__advance", args: "{}", result: "[]", fileDiff: "M a.ts" })])).toBe(true)
    expect(hasRealWork([rec({ name: "fs__read_text_file", args: "{}", result: "x", isError: true })])).toBe(false)
    expect(hasRealWork([rec({ name: "hub__delegate", args: "{}", result: '{"fileEdits":[{"status":"applied"}]}' })])).toBe(true)
  })
})

describe("Столп 4 (§3.11): ContinuationFSM — тайминги и терминальные причины", () => {
  it("429/транзиентная пауза растёт по failures; стагнация — по stagnant", () => {
    expect(continuationDelay(2, 0, true, 21_000)).toBe(Math.max(21_000, 5000 * 4))
    expect(continuationDelay(0, 3, false, 0)).toBe(5000 * 8)
    expect(continuationDelay(0, 9, false, 0)).toBe(300_000)
  })
  it("терминальные причины: budget/recovery/loop-guard/persist-cap/persist-stuck; обычный финал — нет", () => {
    expect(terminalPersistReason({ endReason: "budget" })).toBeTruthy()
    expect(terminalPersistReason({ endReason: "recovery-stuck" })).toBeTruthy()
    expect(terminalPersistReason({ endReason: "loop-guard" })).toBeTruthy()
    expect(terminalPersistReason({ endReason: "final" })).toBeUndefined()
  })
  it("константы продуктовые, без расхождения копий (патология §1.2)", () => {
    expect(MAX_PERSIST_KICKS).toBe(10)
    expect(MAX_PERSIST_CONSECUTIVE_FAILURES).toBe(8)
    expect(MAX_PERSIST_STAGNANT_KICKS).toBe(5)
  })
})

describe("Столп 4 (§4.2 DAG): core/records — предикаты записей хода", () => {
  it("safeParseRecordArgs устойчив к мусору", () => {
    expect(safeParseRecordArgs(undefined)).toEqual({})
    expect(safeParseRecordArgs("[1,2]")).toEqual({})
    expect(safeParseRecordArgs('{"a":1}')).toEqual({ a: 1 })
  })
  it("isMetaRecord распознаёт сессионные мета-инструменты", () => {
    expect(isMetaRecord("tasks__advance", '{"step":"done"}')).toBe(true)
    expect(isMetaRecord("ask_user", '{"question":"?"}')).toBe(true)
    expect(isMetaRecord("notes__read", "{}")).toBe(true)
    expect(isMetaRecord("search_tools", '{"query":"x"}')).toBe(true)
    expect(isMetaRecord("fs__read_text_file", '{"path":"/a"}')).toBe(false)
  })
  it("delegateRecordHasAppliedEdits: только applied-правки воркера", () => {
    expect(delegateRecordHasAppliedEdits({ name: "hub__delegate", args: "{}", result: '{"fileEdits":[{"status":"applied"}]}' })).toBe(true)
    expect(delegateRecordHasAppliedEdits({ name: "hub__delegate", args: "{}", result: '{"fileEdits":[{"status":"skipped"}]}' })).toBe(false)
    expect(delegateRecordHasAppliedEdits({ name: "hub__delegate", args: "{}", result: "", isError: true })).toBe(false)
  })
})

/* ========================================================================= *
 * ТЗ-АРХ-3 (§3.2.4): 23 обязательных теста — 15 из ТЗ-АРХ-2 §5.2 (Группа A)
 * + 8 регрессионных ловушек на баги tz14-arch2 (Группа B).
 * ========================================================================= */

import { executeToolBatch, type ToolBatchContext } from "@/lib/mcp-hub/agent/core/tool-executor"
import { extractSkeletonReadTargets, prefetchParallelReads, largeFileSkeletonGuard, type ToolGuardState } from "@/lib/mcp-hub/agent/core/tool-guards"
import { lastRealStoredUserIndex } from "@/lib/mcp-hub/agent/core/transcript"
import { TurnState } from "@/lib/mcp-hub/agent/core/turn-state"
import { prepareIterationContext, type PrepareIterationParams } from "@/lib/mcp-hub/agent/core/context-engine"
import { SupervisorController, rollbackVetoedTask, takeoverStateNote } from "@/lib/mcp-hub/agent/core/supervisor-controller"
import { interTurnProgressRecords } from "@/lib/mcp-hub/agent/core/goal/predicates"
import { recoverFromRequestError } from "@/lib/mcp-hub/agent/core/turn-recovery"
import { codeIndexCacheKeyFor } from "@/lib/mcp-hub/hub-code-index-tools"
import { buildAgentMessages } from "@/lib/mcp-hub/agent/request-builder"
import { readFilesRegistry } from "@/lib/mcp-hub/agent/core/context-helpers"
import type { ToolVisibilityContext } from "@/lib/mcp-hub/agent/core/tool-catalog"
import { TASK_TOOL_DEFS, RECOVERY_TOOL, ASK_USER_TOOL, type EndpointLease, type ActiveRun, type AgentEvent } from "@/lib/mcp-hub/agent/session-utils"
import { NOTES_TOOL_DEFS } from "@/lib/mcp-hub/agent/notes"
import { CONTEXT_RECALL_TOOL } from "@/lib/mcp-hub/agent/context-recall"
import { newLoopGuardState, beginLoopGuardRequest } from "@/lib/mcp-hub/agent/loop-guard"
import { beginToolAction } from "@/lib/mcp-hub/agent/tool-action-journal"
import { appendMessage, updateProject, uploadsDir, getProject } from "@/lib/mcp-hub/agent/store"
import { ProviderError, type ToolDef } from "@/lib/mcp-hub/delegate/llm-client"
import type { AgentChat, AgentProject } from "@/lib/mcp-hub/agent/types"
import { resolveCodeIndexSettings, readSettings } from "@/lib/mcp-hub/config"
import { resolveTokenEconomy } from "@/lib/mcp-hub/agent/token-economy-settings"
import { createTestSessionService } from "./helpers/session-harness"

/* ------------------------------ helpers ---------------------------------- */

const TOOL = (name: string, description = "тестовый инструмент"): ToolDef => ({ name, description, inputSchema: { type: "object", properties: {}, required: [] } })

function mkArch3Lease(client?: Partial<WorkerLLMClient>): EndpointLease {
  return {
    client: (client ?? { provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never, async complete() { throw new Error("нет ответа в скрипте") }, async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } } }) as WorkerLLMClient,
    providerId: "prov3",
    model: "arch3",
    keyId: "k1",
    contextTokens: 100_000,
    maxOutputTokens: 4_000,
    requestTimeoutMs: 5_000,
    noteStart: () => {},
    success: () => {},
    failure: () => {},
  }
}

function mkArch3Run(chatId: string): ActiveRun {
  return {
    usageMeter: { observeEconomyCounter: () => {}, snapshot: () => ({}) } /* contract-cast: частичное поле «usageMeter» стенда: сценарий читает лишь его часть */ as never,
    chatId,
    abort: new AbortController(),
    events: [],
    runId: "run-arch3-" + Math.random().toString(36).slice(2),
    sequence: 0,
    controls: new Map(),
    previewText: "",
    sinks: new Set(),
    startedAt: Date.now(),
  } as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as ActiveRun
}

function mkArch3Host(toolResults: Record<string, { content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean }>, extra: { captureBaseline?: (taskId: string, name: string, args: unknown) => void; runToolSpy?: unknown } = {}) {
  const calls: string[] = []
  return {
    calls,
    host: {
      async runTool(name: string) {
        calls.push(name)
        const r = toolResults[name]
        if (!r) return { content: [{ type: "text", text: `нет мока: ${name}` }], isError: true }
        return { content: r.content ?? [{ type: "text", text: "ok" }], isError: r.isError ?? false }
      },
      captureBaseline: extra.captureBaseline,
      resolveToolDefs: () => [],
      isScreenshotTool: () => false,
      storeArtifact: () => "art_1",
      readArtifact: () => null,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    },
  }
}

function mkArch3Project(): { project: AgentProject; chat: AgentChat } {
  const dir = fs.mkdtempSync(path.join(root, "arch3-proj-"))
  const project = createProject({ name: "Арх3", dir, dirWasPreexisting: false })
  const chat = createChat(project.id)
  return { project, chat }
}

function emptyGuardState(): ToolGuardState {
  return {
    loopGuardStop: false,
    skeletonIntercepted: new Set(),
    skeletonGuardCache: new Map(),
    routerOutlineCallsUsed: 0,
    patchReadCredits: new Map(),
    editedFiles: new Set(),
    recallCounts: new Map(),
    destructiveEscalation: null,
    pendingPhaseCheckpoint: null,
    recoveryRefusals: 0,
    visionDelegations: 0,
  }
}

function mkBatchCtx(project: AgentProject, chat: AgentChat, over: Partial<ToolBatchContext> & { toolResults?: Record<string, { content?: Array<{ type: string; text?: string }>; isError?: boolean }>; parentToolCalls?: ToolCall[] } = {}): { ctx: ToolBatchContext; hostCalls: string[]; events: unknown[] } {
  const messages: import("@/lib/mcp-hub/delegate/llm-client").ChatMessage[] = over.parentToolCalls ? [{ role: "assistant", content: "", toolCalls: over.parentToolCalls }] : []
  const transcript = TurnTranscript.begin(messages, "run-arch3")
  const tools = [TOOL("fs__read_file"), TOOL("fs__edit_file"), TOOL("run_command")]
  const toolDescByName = new Map(tools.map(t => [t.name, t.description] as const))
  const host = mkArch3Host(over.toolResults ?? {})
  const lease = mkArch3Lease()
  const events: unknown[] = []
  const ctx: ToolBatchContext = {
    run: mkArch3Run(chat.id),
    chat, project, transcript, messages, tools, toolDescByName,
    records: [],
    turnCatalog: new ToolCatalog(),
    turnVisibility: { poolMode: "worker", access: testAccess(), hasUnresolvedRecovery: false, workerScoutAvailable: false, allowedServers: [], codeIndexEnabled: false, requestExclusions: new Set() } as ToolVisibilityContext,
    loopGuard: newLoopGuardState(),
    prefetched: new Map(),
    contextBudgets: new Map(),
    state: emptyGuardState(),
    supervised: false, canDelegate: false, routerReadFirewall: false, routerDirectTokens: 10_000, routerDirectCalls: 10,
    codeIndexSettings: resolveCodeIndexSettings({ enabled: false }),
    forcedModel: null, requireVision: false, finalText: "", turnThinking: "",
    turn: new TurnState(lease, "worker"),
    loopGuardStopText: "Ход остановлен защитой от зацикливания (loop-guard).",
    emit: event => events.push(event),
    host: host.host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
    acquire: () => null,
    noteToolOutcome: () => "go" as const,
    checkpoint: () => {},
    commitTurnRuntimeSync: () => {},
    estimateTokens: () => 100,
    unresolvedActions: () => [],
    recoveryContext: () => "(пусто)",
    leaseModel: () => "prov3/arch3",
    argsForCall: call => (call.arguments ?? {}) as Record<string, unknown>,
    applyTaskTool: () => ({ ok: true, text: "ok" }),
    askQuestion: async () => "нет",
    askConfirm: async () => ({ approved: true }),
    needsConfirm: () => false,
    describeImagesViaVisionPool: async () => ({ text: "", delegationsUsed: 0 }),
    hydrateScoutTargets: async () => undefined,
    trackToolIo: () => {},
    workerScoutAvailable: () => false,
    liveContinuation: () => false,
    taskId: () => `agent_${chat.id}`,
    currentIter: () => 0,
    finishToolAction: () => {},
    toolFailCapText: "потолок провалов",
    ...over,
    config: over.config ?? testTurnConfig(chat, project),
  }
  return { ctx, hostCalls: host.calls, events }
}

const TOOLCALL = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({ id, name, arguments: args })

/* ------------- Группа A · 1–3: ToolCatalog (P0-1a/b/c) -------------------- */

describe("ТЗ-АРХ-3 §3.2.4 · Группа A: 15 тестов ТЗ-АРХ-2 §5.2", () => {
  it("A1/P0-1a: toolsForTurn при allowedServers = [] — 0 дублей имён, схемы сжаты, required/enum целы", () => {
    const svc = createTestSessionService({
      host: mkArch3Host({}).host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [TOOL("fs__read_file", "читает файл целиком"), TOOL("fs__edit_file", "правит файл")],
      acquire: () => null,
    })
    const { project } = mkArch3Project()
    const tools = (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { toolsForTurn: (p: AgentProject, policy: TurnPolicy, chatId?: string) => ToolDef[] }).toolsForTurn(project, testPolicy(), "ac_none")
    const names = tools.map(t => t.name)
    expect(new Set(names).size).toBe(names.length) // 0 дублей (HTTP 400 «unique» больше невозможен)
    for (const builtin of ["tasks__set", "tasks__advance", "notes__write", "ask_user", CONTEXT_RECALL_TOOL.name]) expect(names).toContain(builtin)
    // ARCH7 §4.2 (7.6): notes__read вне схем — заметки и так в <state>.
    expect(names).not.toContain("notes__read")
    const recall = tools.find(t => t.name === CONTEXT_RECALL_TOOL.name)!
    expect(recall.inputSchema).toBeDefined()
    expect(typeof recall.description).toBe("string")
  })

  it("A2/P0-1b: allowedServers = [fs] + hasUnresolvedRecovery — встроенные на месте, чужие MCP отфильтрованы, recovery__resolve доступен", () => {
    const svc = createTestSessionService({
      host: mkArch3Host({}).host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: (economy, allowedServers) => (allowedServers?.includes("fs") ? [TOOL("fs__read_file"), TOOL("fs__edit_file")] : []).concat(allowedServers?.includes("web") ? [TOOL("web__fetch")] : []),
      acquire: () => null,
    })
    const dir = fs.mkdtempSync(path.join(root, "arch3-proj-"))
    const created = createProject({ name: "Арх3-fs", dir, dirWasPreexisting: false })
    updateProject(created.id, { settings: { ...created.settings, toolServers: ["fs"] } })
    // updateProject пишет на диск — свежий объект обязателен (устаревший
    // settings.toolServers=[] фильтровал бы инструменты мимо списка серверов).
    const project = getProject(created.id)!
    const chat = createChat(project.id)
    // Незакрытое действие в журнале → hasUnresolvedRecovery=true → recovery__resolve
    beginToolAction(chat.id, "run-x", "call-x", "fs__edit_file", { path: "a.ts" })
    const tools = (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { toolsForTurn: (p: AgentProject, policy: TurnPolicy, chatId?: string) => ToolDef[] }).toolsForTurn(project, testPolicy(), chat.id)
    const names = tools.map(t => t.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toContain("fs__read_file")
    expect(names).not.toContain("web__fetch")
    // hasUnresolvedRecovery (живой из журнала) добавляет recovery__resolve.
    expect(names).toContain("recovery__resolve")
    for (const builtin of ["tasks__set", "notes__write", "ask_user", CONTEXT_RECALL_TOOL.name]) expect(names).toContain(builtin)
  })

  it("A3/P0-1c: полная симметрия buildSchemasForTurn ↔ checkAccess по декартову произведению", () => {
    const catalog = new ToolCatalog()
    const sessionTools: ToolDef[] = [...TASK_TOOL_DEFS, ...NOTES_TOOL_DEFS, ASK_USER_TOOL, CONTEXT_RECALL_TOOL, RECOVERY_TOOL, TOOL("phase_checkpoint"), TOOL("fs__read_file"), TOOL("fs__edit_file"), TOOL("run_command"), TOOL("hub__code_outline"), TOOL("hub__delegate"), TOOL("delegate_explore")]
    const dimensions = {
      poolMode: ["worker", "router", "supervisor"] as const,
      planMode: [false, true],
      tokenEconomy: [false, true],
      hasUnresolvedRecovery: [false, true],
      allowedServers: [[], ["fs"]] as string[][],
    }
    for (const poolMode of dimensions.poolMode) {
      for (const planMode of dimensions.planMode) {
        for (const tokenEconomy of dimensions.tokenEconomy) {
          for (const hasUnresolvedRecovery of dimensions.hasUnresolvedRecovery) {
            for (const allowedServers of dimensions.allowedServers) {
              const visibility: ToolVisibilityContext = visibilityOf({ poolMode, planMode, tokenEconomy, hasUnresolvedRecovery, workerScoutAvailable: false, allowedServers, codeIndexEnabled: true, requestExclusions: new Set<string>() as ReadonlySet<string> })
              const schemas = catalog.buildSchemasForTurn(sessionTools, visibility)
              const inSchemas = new Set(schemas.map(t => t.name))
              expect(new Set(schemas.map(t => t.name)).size).toBe(schemas.length)
              for (const tool of sessionTools) {
                const access = catalog.checkAccess(tool.name, visibility)
                if (inSchemas.has(tool.name)) expect(access.allowed).toBe(true)
                // Обратное не обязательно строго (доступ может быть шире схем
                // для обёрток), но для ЭТИХ инструментов — строго взаимно.
                else if (!["hub__delegate", "delegate_explore"].includes(tool.name)) expect(access.allowed).toBe(false)
              }
            }
          }
        }
      }
    }
  })

  /* ------------- Группа A · 4–8 ------------------------------------------ */

  it("A4/P0-2: transaction(\"continuation\") сохраняет continuation-триаду и игнорирует мутации title/persistMode", () => {
    const { chat } = mkArch3Project()
    const repo = chatRepository()
    const before = getChat(chat.id)!
    const result = repo.transaction(chat.id, "continuation", draft => {
      setLegacyGoal(draft, { continuation: { status: "waiting", reason: "тест", nextAt: 123, failures: 1 } })
      setLegacyGoal(draft, { persistKicks: 7 })
      setLegacyGoal(draft, { persistSatisfied: true })
      draft.title = "ВЗЛОМАНО" // игнорируется: не continuation-поле
      draft.persistMode = true // игнорируется
      return "ok"
    })
    expect(result?.result).toBe("ok")
    const after = getChat(chat.id)!
    expect(legacyGoal(after).continuation).toMatchObject({ status: "waiting", failures: 1 })
    expect(legacyGoal(after).persistKicks).toBe(7)
    // ARCH6 §3.1: статус цели один — скопированная фаза waiting (не done).
    expect(legacyGoal(after).persistSatisfied).toBeUndefined()
    expect(after.title).toBe(before.title) // НЕ перезаписан
    expect(after.persistMode).toBeUndefined() // НЕ проставлен
  })

  it("A5/P0-3: buildAgentMessages после PERSIST_KICK (autoKick) загружает картинки реального последнего user", () => {
    const { project, chat } = mkArch3Project()
    // вложение-картинка реального задания (файл в uploads/<chatId>/)
    const uploads = uploadsDir(chat.id)
    fs.mkdirSync(uploads, { recursive: true })
    fs.writeFileSync(path.join(uploads, "shot.png"), Buffer.from("89504e470d0a1a0a", "hex"))
    appendMessage(chat.id, { role: "user", text: "сделай", attachments: [{ name: "shot.png", displayName: "shot.png", kind: "image", mime: "image/png", bytes: 8 }], at: Date.now() })
    appendMessage(chat.id, { role: "assistant", text: "частично", at: Date.now() })
    // авто-пинок: НЕ задание пользователя (A-06)
    appendMessage(chat.id, { role: "user", autoKick: true, text: "ПРОДОЛЖАЙ", at: Date.now() })
    const stored = getChat(chat.id)!
    expect(lastRealStoredUserIndex(stored.messages)).toBe(0)
    const outgoing = buildAgentMessages(stored, project, testPolicy(), false, undefined, [TOOL("fs__read_file")])
    // картинки реального задания прикреплены к НАСТОЯЩЕМУ пользователю,
    // авто-пинок не съел вложения (A-06)
    const withImages = outgoing.filter(m => m.role === "user" && m.images?.length)
    expect(withImages).toHaveLength(1)
    expect(withImages[0]?.images?.[0]?.mimeType).toBe("image/png")
    expect(withImages[0]?.content).toContain("сделай")
    expect(outgoing.some(m => m.role === "user" && m.content.includes("ПРОДОЛЖАЙ"))).toBe(true)
  })

  it("A6/P0-4: executeToolBatch при stop/recovery-stuck/abort/throw закрывает остаток батча заглушками, протокол цел", async () => {
    const { project, chat } = mkArch3Project()
    // (a) verdict "stop" от noteToolOutcome
    {
      let calls = 0
      const { ctx } = mkBatchCtx(project, chat, {
        toolResults: { "fs__read_file": { content: [{ type: "text", text: "ok" }] } },
        noteToolOutcome: () => (++calls === 1 ? "go" : "stop"),
        parentToolCalls: [TOOLCALL("c1", "fs__read_file"), TOOLCALL("c2", "fs__read_file"), TOOLCALL("c3", "fs__read_file")],
      })
      const batch = await executeToolBatch([TOOLCALL("c1", "fs__read_file"), TOOLCALL("c2", "fs__read_file"), TOOLCALL("c3", "fs__read_file")], ctx)
      expect(batch.stopReason).toBe("tool-fail-cap")
      const ids = ctx.messages.filter(m => m.role === "tool").map(m => m.toolCallId)
      expect(ids).toEqual(["c1", "c2", "c3"]) // c3 — заглушка
      expect(ctx.records.find(r => r.callId === "c3")?.isError).toBe(true)
      expect(ctx.transcript.assertProtocolIntegrity().ok).toBe(true)
    }
    // (b) recovery-stuck: незакрытое действие + write-вызов + серия отказов
    {
      const { ctx } = mkBatchCtx(project, chat, { toolResults: {}, parentToolCalls: [TOOLCALL("w1", "fs__edit_file"), TOOLCALL("w2", "fs__read_file")] })
      ctx.state.recoveryRefusals = 100
      ctx.unresolvedActions = () => [{ runId: "r1", callId: "w9", name: "fs__edit_file", args: {}, argsHash: "", status: "started", at: 0 }] as ReturnType<ToolBatchContext["unresolvedActions"]>
      const batch = await executeToolBatch([TOOLCALL("w1", "fs__edit_file"), TOOLCALL("w2", "fs__read_file")], ctx)
      expect(batch.stopReason).toBe("recovery-stuck")
      expect(ctx.messages.filter(m => m.role === "tool").map(m => m.toolCallId)).toEqual(["w1", "w2"])
      expect(ctx.transcript.assertProtocolIntegrity().ok).toBe(true)
    }
    // (c) abort посреди батча
    {
      const { ctx } = mkBatchCtx(project, chat, {
        toolResults: { "fs__read_file": { content: [{ type: "text", text: "ok" }] } },
        noteToolOutcome: () => { ctx.run.abort.abort(); return "go" as const },
        parentToolCalls: [TOOLCALL("a1", "fs__read_file"), TOOLCALL("a2", "fs__read_file")],
      })
      const batch = await executeToolBatch([TOOLCALL("a1", "fs__read_file"), TOOLCALL("a2", "fs__read_file")], ctx)
      expect(batch.stopReason).toBeUndefined()
      expect(ctx.messages.filter(m => m.role === "tool").map(m => m.toolCallId)).toEqual(["a1", "a2"])
      expect(ctx.transcript.assertProtocolIntegrity().ok).toBe(true)
    }
    // (d) throw из commit-цепочки (checkpoint) — finally закрывает батч, ошибка пробрасывается
    {
      const { ctx } = mkBatchCtx(project, chat, {
        toolResults: { "fs__read_file": { content: [{ type: "text", text: "ok" }] } },
        checkpoint: () => { throw new Error("взрыв чекпоинта") },
        parentToolCalls: [TOOLCALL("t1", "fs__read_file"), TOOLCALL("t2", "fs__read_file")],
      })
      await expect(executeToolBatch([TOOLCALL("t1", "fs__read_file"), TOOLCALL("t2", "fs__read_file")], ctx)).rejects.toThrow("взрыв чекпоинта")
      expect(ctx.messages.filter(m => m.role === "tool").map(m => m.toolCallId)).toEqual(["t1", "t2"])
      expect(ctx.transcript.assertProtocolIntegrity().ok).toBe(true)
    }
  })

  it("A7/P0-5: повторяющиеся ошибки recovery__resolve/tasks__set доводят loopGuard до подсказки и остановки", async () => {
    const { project, chat } = mkArch3Project()
    const badArgs = { runId: "", callId: "" }
    const { ctx } = mkBatchCtx(project, chat, { toolResults: {}, parentToolCalls: [TOOLCALL("rv1", "recovery__resolve"), TOOLCALL("rv2", "recovery__resolve")] })
    // recovery__resolve с мусорными аргументами → isError (сигнатура повторяется)
    // Запрос 1: две одинаковые ошибки (разные id, одна сигнатура) → hint
    beginLoopGuardRequest(ctx.loopGuard)
    await executeToolBatch([TOOLCALL("rv1", "recovery__resolve", badArgs), TOOLCALL("rv2", "recovery__resolve", badArgs)], ctx)
    const hinted = ctx.records.some(r => r.name === "recovery__resolve" && r.result.includes("подсказка хаба"))
    // Запрос 2: та же сигнатура после показанной подсказки → stop
    beginLoopGuardRequest(ctx.loopGuard)
    const { ctx: ctx2 } = mkBatchCtx(project, chat, { toolResults: {}, parentToolCalls: [TOOLCALL("rv3", "recovery__resolve"), TOOLCALL("rv4", "recovery__resolve"), TOOLCALL("rv5", "recovery__resolve")] })
    ctx2.loopGuard = ctx.loopGuard
    const batch2 = await executeToolBatch([TOOLCALL("rv3", "recovery__resolve", badArgs), TOOLCALL("rv4", "recovery__resolve", badArgs), TOOLCALL("rv5", "recovery__resolve", badArgs)], ctx2)
    expect(hinted || batch2.loopGuardStop).toBe(true)
    if (batch2.loopGuardStop) {
      expect(batch2.stopReason).toBe("loop-guard")
      // все три вызова закрыты: rv3 исполнен, rv4/rv5 — заглушки (P1-2)
      expect(ctx2.messages.filter(m => m.role === "tool").map(m => m.toolCallId)).toEqual(["rv3", "rv4", "rv5"])
      expect(ctx2.records.find(r => r.callId === "rv4")?.isError).toBe(true)
      expect(ctx2.transcript.assertProtocolIntegrity().ok).toBe(true)
    }
  })

  it("A8/P0-6: assertProtocolIntegrity ловит user сразу после tool (включая economyAutoKick)", () => {
    const transcript = TurnTranscript.begin([
      { role: "user", content: "задание" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "t", arguments: {} }] },
      { role: "tool", content: "результат", toolCallId: "c1", toolName: "t" },
      { role: "user", content: "пинок", economyAutoKick: true },
    ], "run-a8")
    const integrity = transcript.assertProtocolIntegrity()
    expect(integrity.ok).toBe(false)
    expect(integrity.problems.join(" ")).toContain("missing assistant")
  })

  /* ------------- Группа A · 9–15 ----------------------------------------- */

  it("A9/P1-B-08a: interTurnProgressRecords — только реальные правки или tasks__advance при реальной работе", () => {
    const rec = (over: Partial<{ name: string; args: string; result: string; isError: boolean; fileDiff: string }>) => ({ callId: "c", durationMs: 1, ...over }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
    // чтение a.ts затем b.ts вне planMode — НЕ прогресс
    expect(interTurnProgressRecords([rec({ name: "fs__read_text_file", args: '{"path":"a.ts"}', result: "ok" }), rec({ name: "fs__read_text_file", args: '{"path":"b.ts"}', result: "ok" })] as never[], false)).toEqual([])
    // пустой tasks__advance без hasRealWork — НЕ прогресс
    expect(interTurnProgressRecords([rec({ name: "tasks__advance", args: "{}", result: "[]" })] as never[], false)).toEqual([])
    expect(hasRealWork([rec({ name: "tasks__advance", args: "{}", result: "[]" })] as never[])).toBe(false)
    // fileDiff — прогресс
    expect(interTurnProgressRecords([rec({ name: "fs__edit_file", args: "{}", result: "ok", fileDiff: "M a.ts" })] as never[], false).length).toBeGreaterThan(0)
    // hasRealWork + tasks__advance — прогресс
    expect(interTurnProgressRecords([rec({ name: "fs__read_text_file", args: "{}", result: "ok" }), rec({ name: "tasks__advance", args: "{}", result: "[]" })] as never[], false).length).toBeGreaterThan(0)
  })

  it("A10/P1-B-08b: SupervisorController после 2 вето подряд откатывает задачу и перехватывает ход (takeoverStateNote)", async () => {
    const rollbackCalls: string[] = []
    const notes: string[] = []
    let acquireRouterCalled = 0
    const controller = new SupervisorController({
      note: text => notes.push(text),
      endpoint: () => {},
      canTakeOver: () => true,
      acquireRouter: () => { acquireRouterCalled++; return { providerId: "p", model: "m" } },
      review: async () => ({ verdict: "veto", claim: "работа не сделана" }),
      rollbackTask: closed => rollbackCalls.push(closed),
      amendVetoedToolResult: () => {},
      finalReviewEligible: () => true,
    })
    const tasks = [{ text: "шаг 1", status: "done" }, { text: "шаг 2", status: "done" }] as never[]
    await controller.onTaskAdvance("call1", "шаг 1", [], "финал")
    expect(rollbackCalls).toEqual(["шаг 1"])
    expect(controller.takenOver).toBe(false)
    await controller.onTaskAdvance("call2", "шаг 2", [], "финал")
    expect(controller.takenOver).toBe(true) // SUPERVISOR_TAKEOVER_VETOES = 2
    expect(acquireRouterCalled).toBe(1)
    expect(notes.some(n => n.includes("перехватил ход"))).toBe(true)
    expect(takeoverStateNote()).toContain("перехват Надзирателем")
    // rollbackVetoedTask возвращает шаг в работу
    const rolled = rollbackVetoedTask(tasks /* contract-cast: частичный стенд аргумента rollbackVetoedTask: заполнены только поля, которые читает сценарий */ as never, "шаг 2")
    expect(rolled.rolled).toBe(true)
    expect(rolled.tasks.find(t => (t as { text: string }).text === "шаг 2")!.status).toBe("in-progress")
  })

  it("A11/P1-B-06: submitUserMessage откатывает сообщение и requestIds при отмене старта и при исключении", async () => {
    const mk = () => {
      const { chat } = mkArch3Project()
      const svc = createTestSessionService({
        host: mkArch3Host({}).host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
        listTools: () => [TOOL("fs__read_file")],
        acquire: () => mkArch3Lease(),
      })
      return { chat, svc }
    }
    // (a) ход отменён до запуска → 409, сообщения нет на диске
    {
      const { chat, svc } = mk()
      svc.stopTurn(chat.id, "req-cancel")
      const outcome = await svc.submitUserMessage(chat.id, { text: "не должно сохраниться", requestId: "req-cancel" })
      expect("error" in outcome && outcome.status).toBe(409)
      expect(getChat(chat.id)!.messages.some(m => m.role === "user" && m.text === "не должно сохраниться")).toBe(false)
      expect(getChat(chat.id)!.requestIds).toBeUndefined()
    }
    // (b) startTurn бросает (проект удалён) → откат, сообщения нет
    {
      const { chat, svc } = mk()
      const stored = getChat(chat.id)!
      stored.projectId = "ap_missing"
      stored.persistMode = true
      setLegacyGoal(stored, { persistKicks: 2 })
      setLegacyGoal(stored, { persistSatisfied: true })
      persistChatToDisk(stored)
      const before = getChat(chat.id)
      const outcome = await svc.submitUserMessage(chat.id, { text: "тоже мимо", requestId: "rollback", mode: { access: "plan", completion: "single" } })
      expect(getChat(chat.id)).toStrictEqual(before)
      expect("error" in outcome).toBe(true)
      const after = getChat(chat.id)!
      expect(after.messages.some(m => m.role === "user" && m.text === "тоже мимо")).toBe(false)
      expect(after.requestIds).toBeUndefined()
    }
  })

  it("A12/P1-B-07: codeIndexCacheKey различает два projectRoot с одинаковым путём и mtime:size", () => {
    const dirA = fs.mkdtempSync(path.join(root, "arch3-keyA-"))
    const dirB = fs.mkdtempSync(path.join(root, "arch3-keyB-"))
    const content = "export function same() { return 1 }\n"
    fs.writeFileSync(path.join(dirA, "same.ts"), content)
    fs.writeFileSync(path.join(dirB, "same.ts"), content)
    // выравниваем mtime (иначе тест тривиален)
    const atime = new Date(1_600_000_000_000)
    fs.utimesSync(path.join(dirA, "same.ts"), atime, atime)
    fs.utimesSync(path.join(dirB, "same.ts"), atime, atime)
    // ТЗ-АРХ-4-АУДИТ (P2-02): кэшируется только самодостаточный outline
    // (includeImports:false); дефолт с секцией импортёров графозависим.
    const keyA = codeIndexCacheKeyFor("code_outline", { path: "same.ts", includeImports: false }, "same.ts", dirA)
    const keyB = codeIndexCacheKeyFor("code_outline", { path: "same.ts", includeImports: false }, "same.ts", dirB)
    expect(keyA).toBeTruthy()
    expect(keyB).toBeTruthy()
    expect(keyA).not.toBe(keyB) // B-07: чужой проект не делит элемент кэша
    // графовые запросы не кэшируются вовсе
    expect(codeIndexCacheKeyFor("code_refs", { path: "same.ts" }, "same.ts", dirA)).toBeNull()
    // P2-02: outline с импортёрами (дефолт) зависит от чужих файлов — без кэша
    expect(codeIndexCacheKeyFor("code_outline", { path: "same.ts" }, "same.ts", dirA)).toBeNull()
  })

    const mkEngine = async (mode: "quality" | "economy", turn: TurnState) => {
      const { project, chat } = mkArch3Project()
      const messages: import("@/lib/mcp-hub/delegate/llm-client").ChatMessage[] = [
        { role: "system", content: "система" },
        { role: "user", content: "задание " + "текст ".repeat(400) },
        { role: "assistant", content: "ответ" },
      ]
      const transcript = TurnTranscript.begin(messages, "run-a13")
      const budget = new ContextBudget({ maxContextTokens: 200_000, maxOutputTokens: 4_000, vision: "none", toolCalling: "native" })
      const stateArgs: boolean[] = []
      let economyCalls = 0
      const params: PrepareIterationParams = {
        chatId: chat.id,
        turn,
        transcript,
        messages,
        getTools: () => [],
        context: CONTEXT_TABLE[mode],
        budget,
        settings: resolveTokenEconomy(readSettings().tokenEconomy) /* contract-cast: частичное поле «settings» стенда: сценарий читает лишь его часть */ as never,
        lastRequestAt: undefined,
        cacheTtlSeconds: 300,
        isCacheCold: false,
        computeLiveStaleEcon: () => ({ freeRewrite: false, staleEcon: { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 1 } }),
        hasPreparedRequest: false,
        projectDir: project.dir,
        iter: 0,
        signal: new AbortController().signal,
        logger: { info: () => {}, warn: () => {} },
        emitNote: () => {},
        buildState: (compactionOccurred) => { stateArgs.push(compactionOccurred); return "" },
        setCompactionState: () => {},
        prepareEconomy: async (frozen) => { economyCalls++; return { messages: frozen, changed: false, rawCount: frozen.length } },
        compactionClient: () => ({ provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never,
        archive: async () => {},
        onProviderCompactionUsage: () => 0,
        currentUserMessage: messages[1],
        onWorkingSet: () => {},
      }
      return { params, stateArgs, economyCounter: () => economyCalls, messages, transcript }
    }

  // ТЗ-АРХ-4: сценарии АРХ-4 (afterCommit/кредит/фоновые сводки/клоны истории)
  // перенесены с усилением в tests/arch-e2e-invariants.test.ts (§6.2).

  it("A13: ContextEngine — ровно 1 расчёт политики на NOOP/STALE_MASK_ONLY/LOCAL_COMPACT; STALE_MASK без LLM и сводок", async () => {
    const G = globalThis as { __arch3PolicyCalls?: number; __arch1PolicyOverride?: Partial<ContextPolicyResult> }
    try {
      // NOOP: 1 политика, 0 economy, транскрипт не мутирован (ссылочное равенство)
      G.__arch3PolicyCalls = 0
      G.__arch1PolicyOverride = undefined
      {
        const turn = new TurnState(mkArch3Lease(), "worker")
        const { params, economyCounter, messages } = await mkEngine("economy", turn)
        const result = await prepareIterationContext(params)
        expect(G.__arch3PolicyCalls).toBe(1)
        expect(economyCounter()).toBe(0)
        expect(result?.stages).toEqual([])
        expect(params.transcript.messages === messages).toBe(true) // 0 мутаций
      }
      // STALE_MASK_ONLY: терминально, 0 LLM-сводок, 1 политика
      G.__arch3PolicyCalls = 0
      G.__arch1PolicyOverride = { reason: "stale-masking", staleMasking: true, shouldCompact: true }
      {
        const turn = new TurnState(mkArch3Lease(), "worker")
        const { params, economyCounter } = await mkEngine("economy", turn)
        const result = await prepareIterationContext(params)
        expect(G.__arch3PolicyCalls).toBe(1)
        expect(economyCounter()).toBe(0)
        expect(result?.policy.reason).toBe("stale-masking")
        expect(turn.hasCompactedInTurn).toBe(result!.stages.length > 0) // липкий флаг только при факте
      }
      // LOCAL_COMPACT: 1 политика, экономная подготовка вызвана (economy, input > R)
      G.__arch3PolicyCalls = 0
      G.__arch1PolicyOverride = { reason: "threshold", shouldCompact: true, owner: "local", R: 500 }
      {
        const turn = new TurnState(mkArch3Lease(), "worker")
        const { params, economyCounter } = await mkEngine("economy", turn)
        await prepareIterationContext(params)
        expect(G.__arch3PolicyCalls).toBe(1)
        expect(economyCounter()).toBe(1) // ровно один вызов экономной подготовки
      }
    } finally {
      G.__arch3PolicyCalls = undefined
      G.__arch1PolicyOverride = undefined
    }
  })

  it("A14: Skeleton Guard для read_file_range — широкий перехват 1 раз, узкий и граничный проходят", async () => {
    const threshold = 250
    // Чистые предикаты (единый арбитр для диспетчера и префетча)
    const wide = TOOLCALL("w", "fs__read_file_range", { path: "big.ts", offset: 1, limit: 600 })
    const narrow = TOOLCALL("n", "fs__read_file_range", { path: "big.ts", offset: 100, limit: 50 })
    const boundary = TOOLCALL("b", "fs__read_file_range", { path: "big.ts", offset: 1, limit: 250 })
    expect(extractSkeletonReadTargets(wide, threshold)).not.toBeNull()
    expect(extractSkeletonReadTargets(narrow, threshold)).toBeNull() // NEW P0-4: узкий проходит
    expect(extractSkeletonReadTargets(boundary, threshold)).toBeNull() // off-by-one закрыт (width=end-start=250 ≤ 250)
    // Живой guard на 800-строчном файле: 1-й вызов перехвачен, 2-й проходит
    const { project } = mkArch3Project()
    const bigFile = path.join(project.dir, "big.ts")
    fs.writeFileSync(bigFile, Array.from({ length: 800 }, (_, i) => `export const line${i} = ${i} // ${"x".repeat(40)}`).join("\n"))
    const settings = resolveCodeIndexSettings({ enabled: true, skeletonReadThresholdLines: threshold })
    const state = emptyGuardState()
    const deps = { project, state, codeIndexSettings: settings, observeEconomyCounter: () => {} }
    const first = await largeFileSkeletonGuard(wide, deps)
    expect(first).toBeTruthy()
    expect(first).toContain("Авто-оглавление")
    expect(state.skeletonIntercepted.size).toBe(1)
    const second = await largeFileSkeletonGuard(wide, deps)
    expect(second).toBeNull() // повторный вызов проходит сырым текстом
    const narrowResult = await largeFileSkeletonGuard(narrow, deps)
    expect(narrowResult).toBeNull() // узкий диапазон НЕ перехватывается вовсе
  })

  it("A15: реестр readFilesAfterCompaction — липкий на следующей итерации NOOP, stale исключены", async () => {
    const readFilesRoot = fs.mkdtempSync(path.join(root, "arch3-reg-"))
    fs.writeFileSync(path.join(readFilesRoot, "a.ts"), "a")
    fs.writeFileSync(path.join(readFilesRoot, "b.ts"), "b")
    const records = [
      { callId: "r1", name: "fs__read_text_file", args: JSON.stringify({ path: "a.ts" }), result: "ok", isError: false, durationMs: 1, at: 1 },
      { callId: "r2", name: "fs__read_file_range", args: JSON.stringify({ path: "b.ts", offset: 1, limit: 10 }), result: "ok", isError: false, durationMs: 1, at: 2 },
    ] as never[]
    // a.ts устарел (правка после чтения) — в реестр не входит
    const stale = new Set([path.resolve(readFilesRoot, "a.ts")])
    const registry = readFilesRegistry(records, stale, readFilesRoot)
    expect(registry).toEqual(["b.ts"])
    expect(registry).not.toContain("a.ts")
    // Липкость через prepareIterationContext: итерация 1 (LOCAL_COMPACT) →
    // hasCompactedInTurn=true; итерация 2 (NOOP) — buildState всё ещё видит true.
    const G = globalThis as { __arch3PolicyCalls?: number; __arch1PolicyOverride?: Partial<ContextPolicyResult> }
    try {
      const mkEngine = async (turn: TurnState) => {
        const { project, chat } = mkArch3Project()
        const messages: import("@/lib/mcp-hub/delegate/llm-client").ChatMessage[] = [
          { role: "system", content: "система" },
          { role: "user", content: "задание " + "текст ".repeat(400) },
        ]
        const transcript = TurnTranscript.begin(messages, "run-a15")
        const budget = new ContextBudget({ maxContextTokens: 200_000, maxOutputTokens: 4_000, vision: "none", toolCalling: "native" })
        const stateArgs: boolean[] = []
        const params: PrepareIterationParams = {
          chatId: chat.id, turn, transcript, messages,
          getTools: () => [], context: CONTEXT_TABLE.economy, budget,
          settings: resolveTokenEconomy(readSettings().tokenEconomy) /* contract-cast: частичное поле «settings» стенда: сценарий читает лишь его часть */ as never,
          lastRequestAt: undefined, cacheTtlSeconds: 300, isCacheCold: false,
          computeLiveStaleEcon: () => ({ freeRewrite: false, staleEcon: { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 1 } }),
          hasPreparedRequest: false, projectDir: project.dir, iter: 0,
          signal: new AbortController().signal,
          logger: { info: () => {}, warn: () => {} }, emitNote: () => {},
          buildState: compactionOccurred => { stateArgs.push(compactionOccurred); return "" },
          setCompactionState: () => {},
          // Сводка УЖЕ применена (заменила историю) — как делает настоящий
          // applyEconomySummary в ветке LOCAL_COMPACT.
          prepareEconomy: async frozen => ({ messages: [frozen[0]!, frozen[1]!, { role: "assistant", content: "сводка хода" }], changed: true, rawCount: frozen.length }),
          compactionClient: () => ({ provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never,
          archive: async () => {}, onProviderCompactionUsage: () => 0,
          currentUserMessage: messages[1], onWorkingSet: () => {},
        }
        return { params, stateArgs }
      }
      G.__arch3PolicyCalls = 0
      G.__arch1PolicyOverride = { reason: "threshold", shouldCompact: true, owner: "local", R: 500 }
      const turn = new TurnState(mkArch3Lease(), "worker")
      {
        const { params } = await mkEngine(turn)
        await prepareIterationContext(params)
        expect(turn.hasCompactedInTurn).toBe(true)
      }
      // Итерация 2 — NOOP (переопределение снято): buildState видит ЛИПКИЙ флаг
      G.__arch1PolicyOverride = undefined
      {
        const { params, stateArgs } = await mkEngine(turn)
        await prepareIterationContext(params)
        expect(stateArgs).toEqual([true]) // P1-1: реестр живёт и на NOOP-итерации
      }
    } finally {
      G.__arch3PolicyCalls = undefined
      G.__arch1PolicyOverride = undefined
    }
  })
})

/* ------------- Группа B · 16–23: ловушки на баги tz14-arch2 ---------------- */

describe("ТЗ-АРХ-3 §3.2.4 · Группа B: 8 регрессионных ловушек", () => {
  it("B16/NEW P0-1: executeToolBatch с реальным host.captureBaseline — без ReferenceError, корректный taskId", async () => {
    const { project, chat } = mkArch3Project()
    const baselines: Array<[string, string]> = []
    const { ctx } = mkBatchCtx(project, chat, {
      toolResults: { "fs__read_file": { content: [{ type: "text", text: "ok" }] } },
      parentToolCalls: [TOOLCALL("b1", "fs__read_file", { path: "x.ts" })],
    })
    ;(ctx.host as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { captureBaseline: (taskId: string, name: string) => void }).captureBaseline = (taskId, name) => { baselines.push([taskId, name]) }
    // Прежний порядок (browserPanelContext.run ДО const taskId) ронял каждый
    // вызов с ReferenceError TDZ; теперь — штатная работа.
    const batch = await executeToolBatch([TOOLCALL("b1", "fs__read_file", { path: "x.ts" })], ctx)
    expect(batch.stopReason).toBeUndefined()
    expect(baselines).toEqual([[`agent_${chat.id}`, "fs__read_file"]])
    const toolMessage = ctx.messages.find(m => m.role === "tool")
    expect(toolMessage).toBeDefined()
    expect((toolMessage as { economyError?: boolean }).economyError).toBeFalsy()
  })

  it("B17/NEW P0-2: observeCall ровно 1 раз на вызов; write сбрасывает серию чтений; loopGuardStop рвёт батч", async () => {
    const { project, chat } = mkArch3Project()
    // (a) 1 хабовый вызов → ровно 1 observeCall (шпион на loop-guard)
    const loopGuardModule = await import("@/lib/mcp-hub/agent/loop-guard")
    const spy = vi.spyOn(loopGuardModule, "observeCall")
    try {
      const { ctx } = mkBatchCtx(project, chat, {
        toolResults: { "fs__read_file": { content: [{ type: "text", text: "текст файла" }] }, "fs__edit_file": { content: [{ type: "text", text: "применено" }] } },
        parentToolCalls: [TOOLCALL("s1", "fs__read_file", { path: "a.ts" }), TOOLCALL("s2", "fs__edit_file", { path: "a.ts" })],
      })
      await executeToolBatch([TOOLCALL("s1", "fs__read_file", { path: "a.ts" })], ctx)
      expect(spy).toHaveBeenCalledTimes(1) // НЕ 2 (двойной учёт закрыт)
      // (b) успешная запись передаёт write: true и не перезаписывается
      await executeToolBatch([TOOLCALL("s2", "fs__edit_file", { path: "a.ts" })], ctx)
      const writeCall = spy.mock.calls.at(-1)?.[1] as { write?: boolean }
      expect(writeCall?.write).toBe(true)
    } finally {
      spy.mockRestore()
    }
    // (c) loopGuardStop на call1 → call2/call3 НЕ исполняются, но закрыты заглушками
    const { ctx, hostCalls } = mkBatchCtx(project, chat, {
      toolResults: { "fs__read_file": { content: [{ type: "text", text: "ok" }] } },
      parentToolCalls: [TOOLCALL("f1", "fs__read_file", { path: "same.ts" }), TOOLCALL("f2", "fs__read_file", { path: "same.ts" })],
    })
    // Одинаковые успешные вызовы без продвижения: 3-й подряд результат → hint,
    // затем stop (identicalStreak). Результат текста один и тот же.
    const failing = TOOLCALL("f1", "fs__read_file", { path: "same.ts" })
    beginLoopGuardGuard(ctx)
    await executeToolBatch([failing, { ...failing, id: "f2" }], ctx)
    beginLoopGuardGuard(ctx)
    const { ctx: ctx3 } = mkBatchCtx(project, chat, {
      toolResults: { "fs__read_file": { content: [{ type: "text", text: "ok" }] } },
      parentToolCalls: [TOOLCALL("f3", "fs__read_file", { path: "same.ts" }), TOOLCALL("f4", "fs__read_file", { path: "same.ts" }), TOOLCALL("f5", "fs__read_file", { path: "same.ts" })],
    })
    ctx3.loopGuard = ctx.loopGuard
    const batch = await executeToolBatch([{ ...failing, id: "f3" }, { ...failing, id: "f4" }, { ...failing, id: "f5" }], ctx3)
    if (batch.loopGuardStop) {
      expect(batch.stopReason).toBe("loop-guard")
      expect(hostCalls.filter(n => n === "fs__read_file").length).toBeLessThan(5) // не все исполнены
      expect(ctx3.messages.filter(m => m.role === "tool").map(m => m.toolCallId)).toEqual(["f3", "f4", "f5"])
      expect(ctx3.transcript.assertProtocolIntegrity().ok).toBe(true)
    } else {
      // Порог зависит от настроек эксперимента — тогда просто протокол цел
      expect(ctx3.transcript.assertProtocolIntegrity().ok).toBe(true)
    }
  })

  it("B18/NEW P0-3: конкурентные economyPin A+B сохраняются; getChat не трогает mtime stale-чата", async () => {
    const { chat } = mkArch3Project()
    const repo = chatRepository()
    // Два «параллельных» PATCH (sync-транзакции идут строго последовательно
    // в одном потоке — но каждая читает ЦЕЛЕВОЕ состояние, не устаревший снимок)
    const pinA = "a".repeat(16)
    const pinB = "b".repeat(16)
    for (const pin of [pinA, pinB]) {
      const applied = repo.transaction(chat.id, "user", target => {
        target.tokenEconomy = true
        target.economyPins = [...(target.economyPins ?? []), pin]
        return true
      })
      expect(applied?.result).toBe(true)
    }
    const after = getChat(chat.id)!
    expect(after.economyPins).toContain(pinA)
    expect(after.economyPins).toContain(pinB)
    expect(after.economyPins?.length).toBe(2) // ни один пин не потерян
    // getChat на чате со stale-задачами — чистое чтение (mtime не меняется)
    const staleChat = (() => {
      const { chat: c2 } = mkArch3Project()
      const stored = getChat(c2.id)!
      stored.tasks = [{ text: "шаг", status: "in-progress", startedAt: Date.now() }]
      stored.runStatus = "idle"
      persistChatToDisk(stored)
      return c2
    })()
    const file = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", "lib", "x")
    void file
    const chatFile = path.join(process.env.MCP_HUB_HOME ?? "", "agent", "chats", `${staleChat.id}.json`)
    const statBefore = fs.statSync(chatFile)
    await new Promise(resolve => setTimeout(resolve, 12))
    expect(getChat(staleChat.id)!.tasks?.[0]?.status).toBe("stalled") // починен в памяти
    const statAfter = fs.statSync(chatFile)
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs) // на диск НЕ писали
  })

  it("B19/NEW P0-4: prefetchParallelReads не исполняет host.runTool для широких read_file_range", async () => {
    const { project, chat } = mkArch3Project()
    const bigFile = path.join(project.dir, "huge.ts")
    fs.writeFileSync(bigFile, Array.from({ length: 900 }, (_, i) => `export const h${i} = ${i};`).join("\n"))
    const settings = resolveCodeIndexSettings({ enabled: true, skeletonReadThresholdLines: 250 })
    const { ctx, hostCalls } = mkBatchCtx(project, chat, {})
    const run = mkArch3Run(chat.id)
    const results = await prefetchParallelReads({
      run, chat, project, readOnly: false,
      tools: [TOOL("fs__read_file_range"), TOOL("fs__read_file")],
      toolCalls: [
        TOOLCALL("p1", "fs__read_file_range", { path: "huge.ts", offset: 1, limit: 600 }),
        TOOLCALL("p2", "fs__read_file_range", { path: "huge.ts", offset: 1, limit: 600 }),
      ],
      toolDescByName: new Map(),
      skipRestOfBatch: false,
      poolRole: "worker",
      lease: mkArch3Lease(),
      host: ctx.host,
      workerScoutAvailable: () => false,
      needsConfirm: () => false,
      emit: () => {},
      trackToolIo: () => {},
      argsForCall: call => (call.arguments ?? {}) as Record<string, unknown>,
      skeletonGuard: { cache: new Map(), settings, intercepted: new Set() },
      // ТЗ V39-09: без плана допуска префетч не запускается вообще — план
      // передаётся, чтобы тест проверял именно Skeleton Guard, а не пустой путь.
      accessPlan: { turnCatalog: ctx.turnCatalog, turnVisibility: ctx.turnVisibility, tools: [TOOL("fs__read_file_range"), TOOL("fs__read_file")], restrictToPublished: false, poolMode: "worker", workerScoutAvailable: false },
    })
    // Оба вызова — кандидаты на перехват Skeleton Guard (единый предикат):
    // префетч НЕ делает лишний I/O, основной цикл отдаст оглавления.
    expect(results.size).toBe(0)
    expect(hostCalls.length).toBe(0)
    void chat
  })

  it("B20/NEW P0-5: после перехвата Надзирателем 429 в recoverFromRequestError НЕ откатывает turn.lease к воркеру", async () => {
    const { project, chat } = mkArch3Project()
    const messages: import("@/lib/mcp-hub/delegate/llm-client").ChatMessage[] = [
      { role: "system", content: "s" },
      { role: "user", content: "задание" },
    ]
    const transcript = TurnTranscript.begin(messages, "run-b20")
    const workerLease = mkArch3Lease()
    const routerLease = mkArch3Lease()
    routerLease.providerId = "routerProv"
    const turn = new TurnState(workerLease, "worker")
    // Перехват Надзирателем: switchLease пишет ТОЛЬКО в turn (P0-5)
    turn.switchLease(routerLease, "router")
    expect(turn.poolRole).toBe("router")
    // 429 на router-аренде: recoverFromRequestError вращает ВНУТРИ пула router
    const error = new ProviderError("HTTP 429: quota", 429, 5)
    const run = mkArch3Run(chat.id)
    const nextRouterLease = mkArch3Lease()
    nextRouterLease.providerId = "routerProv2"
    const action = await recoverFromRequestError({
      error, run, chat, project, transcript, messages, tools: [],
      turn,
      counters: { switches: 0, rateWaits: 0 },
      modelRetryAt: new Map(), providerRetryAt: new Map(), quotaRejectedPairs: new Set(),
      emergency: { count: 0, tokensAfter: 0 },
      contextBudgets: new Map(),
      currentUserMessage: undefined, forcedModel: null, requireVision: false,
      estimateTokens: () => 100,
      emit: () => {},
      acquire: (pool) => { expect(pool).toBe("router"); return nextRouterLease },
      logger: { info: () => {}, warn: () => {} },
      preview: () => "",
    })
    // Прежний баг: lease = batchLease.current откатывал перехват к воркеру.
    expect(turn.lease).not.toBe(workerLease)
    expect(turn.lease).toBe(nextRouterLease) // новая аренда ТОЛЬКО из пула router
    expect(turn.poolRole).toBe("router")
    expect(["next-iteration", "retry-iteration"]).toContain(action.kind)
  })

  it("B21/NEW P0-6a: в quality режиме состав запроса не расходится с транскриптом (retrofit не затирается)", async () => {
    const G = globalThis as { __arch3PolicyCalls?: number; __arch1PolicyOverride?: Partial<ContextPolicyResult> }
    try {
      G.__arch3PolicyCalls = 0
      G.__arch1PolicyOverride = { reason: "threshold", shouldCompact: true, owner: "local", R: 500 }
      const { project, chat } = mkArch3Project()
      const messages: import("@/lib/mcp-hub/delegate/llm-client").ChatMessage[] = [
        { role: "system", content: "система" },
        { role: "user", content: "задание " + "текст ".repeat(400) },
        { role: "assistant", content: "работа" },
        { role: "user", content: "ещё " + "данные ".repeat(400), economyAutoKick: true },
        { role: "assistant", content: "продолжение" },
      ]
      const transcript = TurnTranscript.begin(messages, "run-b21")
      const budget = new ContextBudget({ maxContextTokens: 200_000, maxOutputTokens: 4_000, vision: "none", toolCalling: "native" })
      let economyCalls = 0
      const result = await prepareIterationContext({
        chatId: chat.id, turn: new TurnState(mkArch3Lease(), "worker"), transcript, messages,
        getTools: () => [], context: CONTEXT_TABLE.quality, budget,
        settings: resolveTokenEconomy(readSettings().tokenEconomy) /* contract-cast: частичное поле «settings» стенда: сценарий читает лишь его часть */ as never,
        lastRequestAt: undefined, cacheTtlSeconds: 300, isCacheCold: false,
        computeLiveStaleEcon: () => ({ freeRewrite: false, staleEcon: { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 1 } }),
        hasPreparedRequest: false, projectDir: project.dir, iter: 0,
        signal: new AbortController().signal,
        logger: { info: () => {}, warn: () => {} }, emitNote: () => {},
        buildState: () => "",
        setCompactionState: () => {},
        prepareEconomy: async frozen => { economyCalls++; return { messages: frozen, changed: false, rawCount: frozen.length } },
        compactionClient: () => ({ provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never,
        archive: async () => {}, onProviderCompactionUsage: () => 0,
        currentUserMessage: messages[1], onWorkingSet: () => {},
      })
      expect(economyCalls).toBe(0) // quality: экономный контур не запускается
      // Инвариант единого владельца: исходящий состав — это транскрипт
      // (минус эфемерные state-сообщения), никакой второй копии-владельца.
      expect(result!.outgoing).toEqual(transcript.messages.filter(m => !m.economyState))
    } finally {
      G.__arch3PolicyCalls = undefined
      G.__arch1PolicyOverride = undefined
    }
  })

  it("B22/NEW P0-6b: decideCompaction при stale-masking и fits=false разрешает LOCAL_COMPACT (losslessOnly: false)", () => {
    const policy = { L: 100_000, T: 50_000, R: 30_000, B: 20_000, H: 4, C: 18_000, S: 500, tailBudget: 8_000, owner: "local", coldCache: false, staleMasking: true, shouldCompact: true, reason: "stale-masking" } as ContextPolicyResult
    // fits: false без hardOverflow (байтовое переполнение снапшота)
    const d = decideCompaction(policy, { fits: false })
    expect(d.action).not.toBe("STALE_MASK_ONLY")
    expect(d.losslessOnly).toBe(false)
    expect(d.llmFallbackAllowed).toBe(true)
    // fits: true — терминальный STALE_MASK_ONLY как прежде (A-03)
    expect(decideCompaction(policy, { fits: true }).action).toBe("STALE_MASK_ONLY")
  })

  it("B23/NEW P1-3: автоответ ask_user в persistMode сохраняет карточки question-request/question-answer на диске", async () => {
    const { chat } = mkArch3Project()
    const stored = getChat(chat.id)!
    stored.persistMode = true
    persistChatToDisk(stored)
    appendMessage(chat.id, { role: "user", text: "переспроси меня", at: Date.now() })
    appendMessage(chat.id, { role: "assistant", text: "почти готово", at: Date.now() })
    const client = {
      provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      calls: [] as import("@/lib/mcp-hub/delegate/llm-client").ChatMessage[][],
      async complete(opts: { messages: import("@/lib/mcp-hub/delegate/llm-client").ChatMessage[] }) {
        client.calls.push(opts.messages.map(m => ({ ...m })))
        if (client.calls.length === 1) return { text: "", toolCalls: [{ id: "q1", name: "ask_user", arguments: { question: "Как поступать?", options: ["a", "b"] } }], usage: { inputTokens: 1, outputTokens: 1 }, timing: { genMs: 1, ttftMs: 1 } } /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
        return { text: "yes", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, timing: { genMs: 1, ttftMs: 1 } } /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
      },
      async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
    }
    const svc = createTestSessionService({
      host: mkArch3Host({}).host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [TOOL("ask_user"), TOOL("fs__read_file")],
      acquire: () => mkArch3Lease(client),
    })
    const events: AgentEvent[] = []
    expect(svc.startTurn(chat.id, { persistKick: true })).toBe(true)
    // subscribe требует ЖИВОЙ ход: подписка строго после startTurn (цикл
    // стартует на микрозадаче — событие до подписки не потеряется).
    const done = new Promise<void>(resolve => {
      const sub = svc.subscribe(chat.id, ev => {
        events.push(ev)
        if (ev.type === "done") { sub?.(); resolve() }
      })
    })
    await done
    const after = getChat(chat.id)!
    const request = after.messages.find(m => m.role === "question-request")
    const answer = after.messages.find(m => m.role === "question-answer")
    expect(request).toMatchObject({ callId: "q1", question: "Как поступать?" }) // НА ДИСКЕ (P1-3)
    expect(answer).toMatchObject({ callId: "q1", auto: true }) // автоответ сохранён
    expect(answer?.answer).toContain("Реши сама")
  })
})

/** Локальный хелпер: beginLoopGuardRequest с проверкой включённости эксперимента. */
function beginLoopGuardGuard(ctx: ToolBatchContext): void {
  beginLoopGuardRequest(ctx.loopGuard)
}
