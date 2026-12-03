/**
 * ARCH7 §2.6 (этап 7.6b): UI настройки хуков проекта поверх существующего
 * формата project.settings.hooks — редактирование (строки ↔ группы Claude Code
 * без изменения несохранённого формата), проверка той же функцией, что у API,
 * показ ошибок (путь поля) и последних сбоев команд хуков.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { checkHookRows, hookRowsOf, hooksOfRows, type HookRow } from "@/components/agent/project-hooks-editor"
import { validateProjectHooks, type ProjectHooks } from "@/lib/mcp-hub/pipeline/hooks-format"
import { recentHookFailures, runSessionStartCompactHooks } from "@/lib/mcp-hub/pipeline/hooks"
import { createProject, getProject, updateProject } from "@/lib/mcp-hub/agent/store"

const node = (script: string) => `"${process.execPath}" -e ${JSON.stringify(script)}`

const HOOKS: ProjectHooks = {
  PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo pre", timeout: 5 }] }],
  PostToolUse: [
    { matcher: "apply_patch|fs__write_file", hooks: [{ type: "command", command: "npx prettier --check ." }, { type: "command", command: "npx eslint .", timeout: 60 }] },
    { matcher: "run_command", hooks: [{ type: "command", command: "echo after" }] },
  ],
  PostToolBatch: [{ hooks: [{ type: "command", command: "pnpm typecheck" }] }],
  SessionStart: [{ matcher: "compact", hooks: [{ type: "command", command: "cat NOTES.md" }] }],
}

describe("редактор хуков: строки ↔ формат настроек", () => {
  it("строка на команду; сохранение возвращает те же группы (формат не меняется)", () => {
    const rows = hookRowsOf(HOOKS)
    expect(rows).toHaveLength(6)
    expect(rows[1]).toEqual({ event: "PostToolUse", matcher: "apply_patch|fs__write_file", command: "npx prettier --check .", timeout: "" })
    expect(validateProjectHooks(hooksOfRows(rows))).toEqual(HOOKS)
    expect(checkHookRows(rows)).toEqual({ hooks: HOOKS })
  })

  it("SessionStart всегда сохраняется с источником compact", () => {
    const rows: HookRow[] = [{ event: "SessionStart", matcher: "", command: "cat NOTES.md", timeout: "" }]
    expect(checkHookRows(rows).hooks).toEqual({ SessionStart: [{ matcher: "compact", hooks: [{ type: "command", command: "cat NOTES.md" }] }] })
  })

  it("нет строк — хуков нет (сохранение сбрасывает их)", () => {
    expect(checkHookRows([])).toEqual({})
    expect(hookRowsOf(undefined)).toEqual([])
  })

  it("ошибки показываются до сохранения: пустая команда, плохой matcher, таймаут", () => {
    expect(checkHookRows([{ event: "PostToolUse", matcher: "apply_patch", command: "", timeout: "" }]).error).toMatch(/hooks\.PostToolUse\[0\]\.hooks\[0\]/)
    expect(checkHookRows([{ event: "PreToolUse", matcher: "(", command: "x", timeout: "" }]).error).toMatch(/регулярное выражение/)
    expect(checkHookRows([{ event: "PreToolUse", matcher: "", command: "x", timeout: "-1" }]).error).toMatch(/Строка 1: таймаут/)
  })
})

describe("проверка формата (общая для API и UI)", () => {
  it("SessionStart: matcher, не подходящий к «compact», отклоняется", () => {
    expect(() => validateProjectHooks({ SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "x" }] }] })).toThrow(/только источник «compact»/)
    expect(validateProjectHooks({ SessionStart: [{ matcher: "compact|resume", hooks: [{ type: "command", command: "x" }] }] })).toBeTruthy()
    expect(validateProjectHooks({ SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "x" }] }] })).toBeTruthy()
  })

  it("updateProject: ошибка с путём поля; null — сброс хуков", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-ui-"))
    const project = createProject({ name: "Хуки", dir, dirWasPreexisting: true })
    expect(() => updateProject(project.id, { settings: { hooks: { PostToolUse: [{ hooks: [] }] } } })).toThrow(/hooks\.PostToolUse\[0\]\.hooks/)
    updateProject(project.id, { settings: { hooks: HOOKS } })
    expect(getProject(project.id)?.settings.hooks).toEqual(HOOKS)
    // null приходит из JSON тела PATCH (сброс); тип поля — ProjectHooks | undefined, поэтому через JSON.
    updateProject(project.id, { settings: JSON.parse('{"hooks":null}') })
    expect(getProject(project.id)?.settings.hooks).toBeUndefined()
  })
})

describe("сбои команд хуков — для показа в настройках проекта", () => {
  it("код выхода ≠ 0 попадает в recentHookFailures с каталогом проекта", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-fail-"))
    await runSessionStartCompactHooks({ SessionStart: [{ matcher: "compact", hooks: [{ type: "command", command: node("process.stderr.write('broken'); process.exit(3)") }] }] }, dir)
    const failures = recentHookFailures(dir)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ event: "SessionStart", exitCode: 3, timedOut: false, message: "broken", cwd: dir })
    expect(recentHookFailures(path.join(dir, "other"))).toEqual([])
  })
})
