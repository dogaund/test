/**
 * [unit]/[process] Нативные команды: run_command (defaultCwd, digest и recallMode, разбор вывода тестов/сборок, обрезка с сохранением итога) и apply_patch (каталог проекта, loose-совпадение, относительные пути).
 *
 * ARCH5 §4.2: доменный набор, собранный из хронологических файлов (tz13-*, c22-*,
 * audit-*, defects-*, arch4-*, tz13-methods). Каждый перенесённый блок — в
 * обёртке «из <источник>» со СВОИМИ хелперами и хуками (области не пересекаются).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { runCommand, digestCommandResult, parseCommandOutput, formatCommandResult } from "@/lib/mcp-hub/bash-tool"
import { applyPatch, APPLY_PATCH_TOOL_NAME } from "../lib/mcp-hub/apply-patch-tool"
import { browserPanelContext } from "../lib/mcp-hub/agent/browser-panel-context"
import { fileScope } from "../lib/mcp-hub/agent/file-observations"
import { readFileRange, grepFiles } from "../lib/mcp-hub/native-tools"
import { ResultStore } from "../lib/mcp-hub/result-store"

describe("из tz13-c17-audit-fixes", () => {

// ---------------------------------------------------------------------------
// D-06 (P1): cwd команды — каталог проекта из контекста панели
// ---------------------------------------------------------------------------

describe("c17 · D-06 (P1): defaultCwd в run_command", () => {
  it("без args.cwd команда исполняется в defaultCwd, а не в allowedDirectories[0]", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "bash-base-"))
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "bash-proj-"))
    try {
      const text = await runCommand(
        { command: "node -e \"console.log(process.cwd())\"" },
        { allowedDirectories: [base, project], dirsEnforced: true, defaultCwd: project },
      )
      expect(text).toContain(project)
      expect(text).not.toContain(base)
      // Фоллбек без контекста проекта — прежний (первая разрешённая директория).
      const legacy = await runCommand(
        { command: "node -e \"console.log(process.cwd())\"" },
        { allowedDirectories: [base, project], dirsEnforced: true },
      )
      expect(legacy).toContain(base)
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
      fs.rmSync(project, { recursive: true, force: true })
    }
  }, 20_000)
})
})

describe("из tz13-c6-recall-bash", () => {

let tmpDir: string
let prevEnv: string | undefined

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c6-recall-"))
  prevEnv = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prevEnv
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("digestCommandResult: recallMode agent/mcp (ТЗ-3 B1)", () => {
  const big = Array.from({ length: 900 }, (_, i) => `строка вывода ${i} с текстом`).join("\n")
  const store = () => (full: string) => { void full; return "abcd1234" }

  it("recallMode=agent: подвал ведёт на recall (ARCH7 7.6: context__recall — алиас) и не упоминает read_result", () => {
    const digest = digestCommandResult("cmd", "код возврата 0", big, "", store(), undefined, "agent")
    expect(digest).toContain('recall {id:"abcd1234", offset:0}')
    expect(digest).not.toContain("context__recall")
    expect(digest).toContain('unit:"lines"')
    expect(digest).not.toContain("read_result")
  })

  it("recallMode=mcp (по умолчанию): внешнему /api/mcp — указатель recall (ARCH7 7.2)", () => {
    const digest = digestCommandResult("cmd", "код возврата 0", big, "", store())
    expect(digest).toContain('recall {id:"abcd1234", offset:0}')
    expect(digest).not.toContain("read_result")
    expect(digest).toContain("recall:abcd1234")
  })
})
})

describe("из tz13-c7-audit-fixes", () => {

let tmpDir: string
let prevEnv: string | undefined

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c7-"))
  prevEnv = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prevEnv
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("ТЗ-4 N-01: apply_patch — defaultCwd (каталог проекта) вместо allowedDirectories[0]", () => {
  it("относительный путь патча применяется в defaultCwd, а не в первый разрешённый каталог", () => {
    const other = path.join(tmpDir, "other-root")
    const proj = path.join(tmpDir, "proj")
    fs.mkdirSync(other)
    fs.mkdirSync(proj)
    fs.writeFileSync(path.join(proj, "a.ts"), "hello\n")
    const patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n-hello\n+hi\n*** End Patch"
    // allowedDirectories[0] = other-root, но проект чата — proj: без defaultCwd
    // патч искал бы a.ts в other-root; с defaultCwd — в proj.
    applyPatch({ patch }, { allowedDirectories: [other, proj], dirsEnforced: true, defaultCwd: proj })
    expect(fs.readFileSync(path.join(proj, "a.ts"), "utf8")).toBe("hi\n")
    expect(fs.existsSync(path.join(other, "a.ts"))).toBe(false)
  })

  it("без defaultCwd сохраняется прежнее поведение (первый разрешённый каталог)", () => {
    const first = path.join(tmpDir, "first-root")
    const second = path.join(tmpDir, "second-root")
    fs.mkdirSync(first)
    fs.mkdirSync(second)
    fs.writeFileSync(path.join(first, "b.ts"), "one\n")
    applyPatch(
      { patch: "*** Begin Patch\n*** Update File: b.ts\n@@\n-one\n+two\n*** End Patch" },
      { allowedDirectories: [first, second], dirsEnforced: true },
    )
    expect(fs.readFileSync(path.join(first, "b.ts"), "utf8")).toBe("two\n")
  })
})

describe("ТЗ-4 N-03: loose-совпадение переносит дельту ведущего отступа", () => {
  it("ханк с меньшим отступом вставляется с отступом файла (пропорциональное сжатие)", () => {
    const proj = path.join(tmpDir, "proj")
    fs.mkdirSync(proj)
    // Файл: def с отступом 4, тело — 8. Модель прислала 2/4 (сжатие ×2).
    fs.writeFileSync(path.join(proj, "a.py"), "def f():\n    return 1\n")
    applyPatch(
      {
        patch: "*** Begin Patch\n*** Update File: a.py\n@@\n def f():\n-  return 1\n+  return 2\n*** End Patch",
      },
      { allowedDirectories: [proj], dirsEnforced: true, defaultCwd: proj },
    )
    // Контекст 2→4 (дельта 2), удаление 2→4 относительно хунка... ханк: контекст
    // «def f():» (0), удаление «  return 1» (2). Файл: 0 и 4. Максимум дельт = 4-2 = 2?
    // Нет: у файла тело — 4 пробела («    return 1»), у хунка — 2 → дельта 2,
    // вставка «  return 2» сдвигается на 2 → «    return 2».
    expect(fs.readFileSync(path.join(proj, "a.py"), "utf8")).toBe("def f():\n    return 2\n")
  })

  it("точное совпадение не сдвигает вставки (осознанный dedent остаётся dedent'ом)", () => {
    const proj = path.join(tmpDir, "proj2")
    fs.mkdirSync(proj)
    fs.writeFileSync(path.join(proj, "b.py"), "def f():\n    return 1\n")
    applyPatch(
      {
        patch: "*** Begin Patch\n*** Update File: b.py\n@@\n def f():\n-    return 1\n+return 2\n*** End Patch",
      },
      { allowedDirectories: [proj], dirsEnforced: true, defaultCwd: proj },
    )
    expect(fs.readFileSync(path.join(proj, "b.py"), "utf8")).toBe("def f():\nreturn 2\n")
  })
})

describe("ТЗ-4 N-02: база относительных путей — каталог проекта из контекста", () => {
  it("fileScope для hub-инструмента берёт projectDir, вне контекста — process.cwd()", () => {
    const proj = path.join(tmpDir, "ws")
    fs.mkdirSync(proj)
    const inContext = browserPanelContext.run({ chatId: "chat_x", projectDir: proj }, () =>
      fileScope({ name: APPLY_PATCH_TOOL_NAME, arguments: { patch: "x" } }))
    expect(inContext.local).toBe(true)
    expect(inContext.cwd).toBe(proj)
    const outside = fileScope({ name: APPLY_PATCH_TOOL_NAME, arguments: { patch: "x" } })
    expect(outside.cwd).toBe(process.cwd())
  })

  it("grep_files и read_file_range понимают относительные пути от baseDir", async () => {
    const proj = path.join(tmpDir, "site")
    fs.mkdirSync(proj)
    fs.writeFileSync(path.join(proj, "a.txt"), "alpha\nbeta\n")
    const read = await readFileRange({ path: "a.txt", offset: 1, limit: 1 }, [proj], proj)
    expect(read).toContain("alpha")
    const grep = await grepFiles({ path: ".", pattern: "beta" }, [proj], proj)
    expect(grep).toContain("a.txt")
  })
})
})

describe("из tz13-methods", () => {

const withEnv = (name: string, value: string | undefined) => {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return () => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous }
}

/* ------------------------------ H2: bash-filter --------------------------- */

const vitestLikeOutput = () => {
  const lines: string[] = []
  for (let i = 1; i <= 300; i++) lines.push(`  ✓ suite${i % 5}: проходит тест номер ${i} с обычным именем (1.${i}ms)`)
  const failed = ["разбор конфига не падает на пустом файле", "повторный запуск читает кэш", "третий падает на границе"]
  for (const name of failed) lines.push(`  × suite1: ${name} (2.5ms)`)
  lines.push("", "Test Files  2 passed | 1 failed (3)", "     Tests  300 passed | 3 failed (303)")
  return lines.join("\n")
}
const tscLikeOutput = () => {
  const lines: string[] = []
  for (let i = 1; i <= 30; i++) lines.push(`src/module${i}.ts(${i * 10},${i}: error TS2304: Cannot find name 'foo${i}'.`)
  lines.push("", "Found 30 errors in 30 files.")
  return lines.join("\n")
}
const eslintLikeOutput = () => {
  const lines: string[] = []
  for (let i = 1; i <= 25; i++) lines.push(`  ${i * 4}:${i}  error  'unused${i}' is defined but never used  no-unused-vars`)
  lines.push("", "✖ 25 problems (25 errors, 0 warnings)")
  return lines.join("\n")
}

describe("parseCommandOutput (ТЗ13 H2)", () => {
  it("vitest-подобный вывод: все имена упавших тестов и итоговая строка", () => {
    const parsed = parseCommandOutput(vitestLikeOutput(), "")
    expect(parsed.failedTests).toEqual(["suite1: разбор конфига не падает на пустом файле", "suite1: повторный запуск читает кэш", "suite1: третий падает на границе"])
    expect(parsed.summary).toBe("Tests  300 passed | 3 failed (303)")
  })
  it("tsc-подобный вывод: все строки error TS, итог Found N errors", () => {
    const parsed = parseCommandOutput(tscLikeOutput(), "")
    expect(parsed.totalErrors).toBe(30)
    expect(parsed.errors).toHaveLength(20)
    expect(parsed.errors[0]).toContain("error TS2304")
    expect(parsed.summary).toBe("Found 30 errors in 30 files.")
  })
  it("eslint-подобный вывод: ошибки линтера", () => {
    const parsed = parseCommandOutput(eslintLikeOutput(), "")
    expect(parsed.totalErrors).toBe(25)
    expect(parsed.errors.length).toBe(20)
    expect(parsed.summary).toContain("25 problems")
  })
  it("неизвестный формат: итог — последняя непустая строка, начала и конец на месте", () => {
    const text = Array.from({ length: 500 }, (_, i) => `строка номер ${i + 1} обычного лога`).join("\n")
    const parsed = parseCommandOutput(text, "")
    expect(parsed.failedTests).toEqual([])
    expect(parsed.summary).toBe("строка номер 500 обычного лога")
    expect(parsed.head).toContain("строка номер 1")
    expect(parsed.tail).toContain("строка номер 500")
  })
})

describe("formatCommandResult / digestCommandResult (ТЗ13 H2)", () => {
  it("при выключенном фильтре формат побайтно прежний", () => {
    const restore = withEnv("MCP_HUB_EXPERIMENT", undefined)
    try {
      const legacy = `$ npm test\n[код возврата 1, 42 мс, оболочка sh, cwd /tmp]\n\n--- stdout ---\n${vitestLikeOutput()}\n\n--- stderr ---\nничего`
      const formatted = formatCommandResult("npm test", "код возврата 1, 42 мс, оболочка sh, cwd /tmp", vitestLikeOutput(), "ничего")
      expect(formatted).toBe(legacy)
    } finally { restore() }
  })
  it("дайджест: код выхода, итог, упавшие тесты, первые 20 ошибок, начало и конец, recall:id", () => {
    const big = tscLikeOutput() + "\n" + Array.from({ length: 800 }, (_, i) => `хвостовая строка ${i}`).join("\n")
    let stored: string | null = null
    const digest = digestCommandResult("npx tsc --noEmit", "код возврата 2, 10 мс, оболочка sh, cwd /tmp", big, "", full => { stored = full; return "abcd1234" })
    expect(stored).toContain("$ npx tsc --noEmit")
    expect(digest).toContain("[код возврата 2")
    expect(digest).toContain("--- итог ---")
    expect(digest).toContain("--- ошибки компилятора/линтера (первые 20 из 30) ---")
    expect(digest).toContain("--- начало stdout ---")
    expect(digest).toContain("--- конец stdout ---")
    expect(digest).toContain("recall:abcd1234")
    expect(digest).toContain('recall {id:"abcd1234", offset:0}')
    expect(digest.length).toBeLessThan(big.length / 3)
  })
  it("хранилище не приняло текст — отдаётся полный вывод без потерь", () => {
    const big = "z".repeat(6_000 + 100)
    const digest = digestCommandResult("cmd", "код возврата 0", big, "", () => null)
    expect(digest).toBe(formatCommandResult("cmd", "код возврата 0", big, ""))
  })
  it("живой runCommand: с флагом — дайджест, без флага — полный формат (побайтно тот же каркас)", async () => {
    const noise = "const out = []; for (let i = 0; i < 1200; i++) out.push('строка вывода номер ' + i + ' достаточно длинная чтобы превысить порог'); console.log(out.join('\\n'))"
    const command = `node -e ${JSON.stringify(noise)}`
    const restoreOff = withEnv("MCP_HUB_EXPERIMENT", undefined)
    let plain: string
    try { plain = await runCommand({ command }, { allowedDirectories: [], dirsEnforced: false }) } finally { restoreOff() }
    expect(plain).toContain("--- stdout ---")
    expect(plain).toContain("строка вывода номер 1199")
    expect(plain.length).toBeGreaterThan(6_000)

    const store = new ResultStore()
    const restoreOn = withEnv("MCP_HUB_EXPERIMENT", "bash-filter")
    let digest: string
    try {
      digest = await runCommand({ command }, { allowedDirectories: [], dirsEnforced: false, filterStore: full => store.store("hub__run_command", full) })
    } finally { restoreOn() }
    expect(digest).toContain("recall:")
    expect(digest).toContain('recall {id:"')
    expect(digest.length).toBeLessThan(plain.length / 2)
    // Полный вывод доступен по recall:id из result-store.
    const id = digest.match(/recall:([0-9a-f]{8})/)?.[1]
    expect(id).toBeTruthy()
    const chunk = store.read(id!, 0, 200_000)
    expect(chunk?.text).toContain("строка вывода номер 1199")
  })
})

/* --------------- Правка 2 ревью: дайджест pytest/Go/Rust/cargo ------------- */

describe("parseCommandOutput: pytest, Go, Rust, cargo (правка 2)", () => {
  it("pytest: FAILED path::test попадает в упавшие (раньше группа терялась)", () => {
    const out = [
      "test session starts",
      "FAILED tests/test_api.py::test_login_rejects_wrong_password - assert 401 == 200",
      "FAILED tests/test_api.py::test_signup_creates_user - assert 'id' in {}",
      "= 2 failed, 13 passed, 1 warning in 0.84s =",
    ].join("\n")
    const parsed = parseCommandOutput(out, "")
    expect(parsed.failedTests).toEqual([
      "tests/test_api.py::test_login_rejects_wrong_password",
      "tests/test_api.py::test_signup_creates_user",
    ])
    expect(parsed.summary).toBe("= 2 failed, 13 passed, 1 warning in 0.84s =")
  })
  it("Go: --- FAIL: TestName и итоговая строка FAIL", () => {
    const out = ["=== RUN   TestParse", "--- FAIL: TestParse (0.00s)", "FAIL", "FAIL\texample.com/pkg\t0.5s", "FAIL"].join("\n")
    const parsed = parseCommandOutput(out, "")
    expect(parsed.failedTests).toContain("TestParse")
    expect(parsed.errors.length).toBeGreaterThan(0)
  })
  it("Rust: test name ... FAILED и итог cargo test result:", () => {
    const out = [
      "test tests::it_works ... ok",
      "test tests::boundary_check ... FAILED",
      "failures:",
      "    tests::boundary_check",
      "test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 8 filtered out",
    ].join("\n")
    const parsed = parseCommandOutput(out, "")
    expect(parsed.failedTests).toContain("tests::boundary_check")
    expect(parsed.summary).toContain("test result: FAILED. 0 passed; 1 failed")
  })
  it("Python Traceback из stderr попадает в ошибки дайджеста", () => {
    const parsed = parseCommandOutput("", ["Traceback (most recent call last):", '  File "m.py", line 1, in <module>', "ZeroDivisionError: division by zero"].join("\n"))
    expect(parsed.errors[0]).toContain("Traceback")
    expect(parsed.stderrHead).toContain("ZeroDivisionError")
  })
})

/* ---------------- Правка 2 ревью: обрезка «начало + конец» ----------------- */

describe("обрезка большого вывода: итог в КОНЦЕ не теряется (правка 2)", () => {
  it("живой прогон ~330 тыс. символов: дайджест видит итог, полный вывод — в хранилище", async () => {
    // Середина обрезается кольцевым буфером (голова 50 тыс. + хвост 150 тыс.),
    // итоговая строка тестов — в САМОМ КОНЦЕ вывода и обязана попасть в дайджест.
    const noise =
      "const out = []; for (let i = 0; i < 3300; i++) out.push('строка вывода номер ' + i + ' с достаточно длинным наполнением чтобы перевалить за кольцевой буфер в двести тысяч символов');" +
      " out.push('Test Files  2 passed | 1 failed (3)'); out.push('     Tests  300 passed | 3 failed (303)'); console.log(out.join('\\n'))"
    const command = `node -e ${JSON.stringify(noise)}`
    const store = new ResultStore()
    const restore = withEnv("MCP_HUB_EXPERIMENT", "bash-filter")
    let digest: string
    try {
      digest = await runCommand({ command }, { allowedDirectories: [], dirsEnforced: false, filterStore: full => store.store("hub__run_command", full) })
    } finally { restore() }
    expect(digest).toContain("Tests  300 passed | 3 failed (303)")
    expect(digest).toContain("--- конец stdout ---")
    expect(digest).toContain("полный вывод")
    const id = digest.match(/recall:([0-9a-f]{8})/)?.[1]
    expect(id).toBeTruthy()
    const chunk = store.read(id!, 0, 400_000)
    expect(chunk?.text).toContain("строка вывода номер 0")
    expect(chunk?.text).toContain("Tests  300 passed | 3 failed (303)")
  })
})
})
