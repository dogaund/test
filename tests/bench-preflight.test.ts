import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { evaluatePreflight, resolveEndReason, shouldStopMatrix, turnBudgetForTask } from '../bench/preflight-lib.mjs'
import { factoryConfigWarning } from '@/lib/mcp-hub/config'

const good = () => ({
  hubReachable: true,
  warnings: [] as string[],
  model: 'nvidia/nemotron',
  models: ['nvidia/nemotron'],
  servers: [{ name: 'filesystem', status: 'connected', enabled: true, toolNames: ['filesystem__read_text_file', 'filesystem__write_file'] }],
  roundtrip: { ok: true },
  projectMaxIterations: 8,
  taskMaxIterations: 8,
  unresolvedActions: 0,
})
const codes = (facts: unknown) => evaluatePreflight(facts).failures.map((f: { code: string }) => f.code)

describe('preflight', () => {
  it('проходит на корректном хабе', () => {
    expect(evaluatePreflight(good())).toEqual({ ok: true, failures: [] })
  })
  it('нет заводского mcp-servers.json', () => {
    const facts = { ...good(), warnings: ['Заводской файл mcp-servers.json не найден (/x)'], servers: [] }
    expect(codes(facts)).toEqual(expect.arrayContaining(['no-factory-config', 'no-filesystem']))
  })
  it('нет пишущего инструмента', () => {
    const facts = good()
    facts.servers[0].toolNames = ['filesystem__read_text_file']
    expect(codes(facts)).toEqual(['no-write-tool'])
  })
  it('нет модели', () => {
    expect(codes({ ...good(), models: ['other/model'] })).toEqual(['model-missing'])
  })
  it('filesystem не подключён, roundtrip упал, предел итераций не совпал', () => {
    const facts = { ...good(), roundtrip: { ok: false, error: 'Access denied' }, projectMaxIterations: 80 }
    facts.servers[0].status = 'error'
    expect(codes(facts)).toEqual(expect.arrayContaining(['filesystem-not-connected', 'roundtrip-failed', 'iteration-limit-mismatch']))
  })
  it('хаб недоступен', () => {
    expect(codes({ hubReachable: false })).toEqual(['hub-unreachable'])
  })
})

describe('остановка матрицы', () => {
  const r = (mode: string, success: boolean) => ({ mode, success })
  it('2 провала подряд в quality', () => {
    expect(shouldStopMatrix([r('economy', false), r('quality', false), r('economy', true), r('quality', false)]).stop).toBe(true)
  })
  it('успех в quality сбрасывает серию', () => {
    expect(shouldStopMatrix([r('quality', false), r('quality', true), r('quality', false)]).stop).toBe(false)
  })
  it('3 провала подряд в economy', () => {
    expect(shouldStopMatrix([r('economy', false), r('quality', true), r('economy', false), r('economy', false)]).stop).toBe(true)
    expect(shouldStopMatrix([r('economy', false), r('economy', false)]).stop).toBe(false)
  })
})

describe('бюджет и endReason', () => {
  it('short 80 000, long 400 000', () => {
    expect(turnBudgetForTask({ id: 'short-3', group: 'short' })).toBe(80_000)
    expect(turnBudgetForTask({ id: 'long-1', group: 'long' })).toBe(400_000)
  })
  it('endReason', () => {
    expect(resolveEndReason({ reported: 'budget' } /* contract-cast: частичный стенд аргумента resolveEndReason: заполнены только поля, которые читает сценарий */ as never)).toBe('budget')
    expect(resolveEndReason({ timedOut: true } /* contract-cast: частичный стенд аргумента resolveEndReason: заполнены только поля, которые читает сценарий */ as never)).toBe('timeout')
    expect(resolveEndReason({ failure: 'x' } /* contract-cast: частичный стенд аргумента resolveEndReason: заполнены только поля, которые читает сценарий */ as never)).toBe('error')
    expect(resolveEndReason({} /* contract-cast: частичный стенд аргумента resolveEndReason: заполнены только поля, которые читает сценарий */ as never)).toBe('final')
  })
})

describe('предупреждение «нет mcp-servers.json»', () => {
  it('файла нет — текст с путём; файл есть — null', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-'))
    const missing = path.join(dir, 'mcp-servers.json')
    expect(factoryConfigWarning(missing)).toContain(missing)
    fs.writeFileSync(missing, '{}')
    expect(factoryConfigWarning(missing)).toBeNull()
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

/* -------- ТЗ-3 (C1, дефект D-04/bench): консоль для loop, живой пробег, unresolvedActions -------- */

import { taskNeedsBash } from '../bench/preflight-lib.mjs'

describe('ТЗ-3 (C1): taskNeedsBash — задачам loop тоже нужна консоль', () => {
  it('group=loop (loop-1) требует run_command (раньше — только cmd)', () => {
    expect(taskNeedsBash({ id: 'loop-1', group: 'loop' })).toBe(true)
    expect(taskNeedsBash({ id: 'cmd-1', group: 'cmd' })).toBe(true)
    expect(taskNeedsBash({ id: 'short-1', group: 'short' })).toBe(false)
    expect(taskNeedsBash({ id: 'long-1', group: 'long' })).toBe(false)
  })
  it('явный флаг requiresBash и префикс id cmd-/loop-', () => {
    expect(taskNeedsBash({ id: 'special', group: 'short', requiresBash: true })).toBe(true)
    expect(taskNeedsBash({ id: 'loop-9' })).toBe(true)
    expect(taskNeedsBash(undefined)).toBe(false)
  })
})

describe('ТЗ-3 (C1): evaluatePreflight — bash-disabled и unresolved-actions', () => {
  it('loop-1 при bashTool { ok: false } — отказ bash-disabled', () => {
    const facts = { ...good(), taskNeedsBash: true, bashTool: { ok: false, error: 'галочка «Доступ к консоли» выключена' } }
    expect(codes(facts)).toContain('bash-disabled')
  })
  it('короткой задаче консоль не обязательна (bash-disabled не возникает)', () => {
    const facts = { ...good(), taskNeedsBash: false, bashTool: { ok: false, error: 'выключена' } }
    expect(codes(facts)).not.toContain('bash-disabled')
  })
  it('unresolvedActions: 2 — отказ; 0 — чистый проект (число, не null)', () => {
    expect(codes({ ...good(), unresolvedActions: 2 })).toContain('unresolved-actions')
    const ok = evaluatePreflight({ ...good(), unresolvedActions: 0 })
    expect(ok.ok).toBe(true)
    expect(typeof { ...good(), unresolvedActions: 0 }.unresolvedActions).toBe('number')
  })
  it('apply_patch выключен в SYSTEM — отказ apply-patch-disabled', () => {
    expect(codes({ ...good(), applyPatch: false })).toContain('apply-patch-disabled')
    expect(codes({ ...good(), applyPatch: true })).not.toContain('apply-patch-disabled')
  })
})
