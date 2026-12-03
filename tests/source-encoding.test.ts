import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const roots: string[] = []
const guard = path.resolve('scripts/test-encoding.mjs')

function fixture(text: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'encoding-zero-'))
  roots.push(root)
  fs.mkdirSync(path.join(root, 'reports'))
  fs.writeFileSync(path.join(root, 'reports', 'encoding-baseline.json'), JSON.stringify({ total: 0, files: {}, visible: { count: 0, notes: 0 } }))
  fs.writeFileSync(path.join(root, 'source.ts'), text)
  return root
}

function check(root: string) {
  return spawnSync(process.execPath, [guard], { cwd: root, encoding: 'utf8' })
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('нулевая базовая линия кодировки', () => {
  it('принимает корректную кириллицу и нулевой долг', () => {
    const result = check(fixture('export const title = "Качество ответа"\n'))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('сейчас:               0')
  })

  it('отклоняет потерянный символ в новом файле', () => {
    const result = check(fixture(`export const title = "${String.fromCharCode(0xfffd)}"\n`))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('нулевая базовая линия нарушена')
  })

  it('не узаконивает порчу, уже попавшую в последний коммит', () => {
    const root = fixture(`export const title = "${String.fromCharCode(0xfffd)}"\n`)
    for (const args of [['init', '--quiet'], ['add', 'source.ts'], ['-c', 'user.name=Encoding Test', '-c', 'user.email=encoding@example.invalid', 'commit', '--quiet', '-m', 'encoding fixture']]) {
      const git = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
      expect(git.status, git.stderr).toBe(0)
    }
    const result = check(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('нулевая базовая линия нарушена')
  })
})
