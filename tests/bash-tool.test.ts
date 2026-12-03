import { describe, it, expect } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { BASH_TOOL_NAME, buildBashTool, buildShellInvocation, runCommand } from "@/lib/mcp-hub/bash-tool"
import { runCliTool } from "@/lib/mcp-hub/sources/cli-source"

/**
 * Консоль (run_command) — самый опасный встроенный инструмент, поэтому тесты
 * проверяют не только «команда выполнилась», но и границы: cwd вне разрешённых
 * директорий, таймаут, код возврата. Windows-ветка проверяется через чистую
 * buildShellInvocation с подставленной platform — реальной Windows-машины нет,
 * но argv и переключение оболочки проверить необходимо.
 */

const tmp = os.tmpdir()

it("Stop kills a running command before it can write a delayed result", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "bash-stop-"))
  const controller = new AbortController()
  const command = `node -e "const fs=require('fs'); fs.writeFileSync('ready',''); setTimeout(()=>fs.writeFileSync('late',''),1000)"`
  const running = runCommand({ command, cwd: dir }, {
    allowedDirectories: [dir], dirsEnforced: true, signal: controller.signal,
  })
  const cancelled = expect(running).rejects.toThrow()
  try {
    for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, "ready")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(fs.existsSync(path.join(dir, "ready"))).toBe(true)
    controller.abort()
    await cancelled
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(fs.existsSync(path.join(dir, "late"))).toBe(false)
  } finally {
    controller.abort()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it("Stop cancels a CLI source command", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "cli-stop-"))
  const controller = new AbortController()
  const running = runCliTool({
    name: "wait", command: process.execPath, cwd: dir,
    args: ["-e", "const fs=require('fs'); fs.writeFileSync('ready',''); setTimeout(()=>fs.writeFileSync('late',''),1000)"],
  }, {}, controller.signal)
  try {
    for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, "ready")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(fs.existsSync(path.join(dir, "ready"))).toBe(true)
    controller.abort()
    expect((await running).ok).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(fs.existsSync(path.join(dir, "late"))).toBe(false)
  } finally {
    controller.abort()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("buildShellInvocation", () => {
  it("на Linux по умолчанию берёт sh -c", () => {
    const inv = buildShellInvocation("echo hi", "auto", "linux", {})

    expect(inv.file).toBe("sh")
    expect(inv.args).toEqual(["-c", "echo hi"])
  })

  it("на Windows по умолчанию берёт PowerShell, а не sh", () => {
    // Главная причина существования этой функции: на win32 никакого sh нет,
    // и запуск бы падал с ENOENT.
    const inv = buildShellInvocation("Get-Location", "auto", "win32", {})

    expect(inv.file).toBe("powershell.exe")
    expect(inv.args[0]).toBe("-NoProfile")
    expect(inv.args[1]).toBe("-NonInteractive")
    expect(inv.args[2]).toBe("-Command")
  })

  it("PowerShell принудительно включает UTF-8, иначе кириллица придёт мусором", () => {
    const inv = buildShellInvocation("echo привет", "powershell", "win32", {})

    expect(inv.args[3]).toContain("[Console]::OutputEncoding=[Text.Encoding]::UTF8")
    expect(inv.args[3]).toContain("echo привет")
  })

  it("cmd.exe берётся из ComSpec и переключается на кодовую страницу 65001", () => {
    const inv = buildShellInvocation("dir", "cmd", "win32", { ComSpec: "C:\\Windows\\System32\\cmd.exe" })

    expect(inv.file).toBe("C:\\Windows\\System32\\cmd.exe")
    // /d отключает AutoRun из реестра, /s сохраняет кавычки, /c выполняет и выходит.
    expect(inv.args.slice(0, 3)).toEqual(["/d", "/s", "/c"])
    expect(inv.args[3]).toContain("chcp 65001")
    expect(inv.args[3]).toContain("dir")
  })

  it("без ComSpec падает на cmd.exe из PATH", () => {
    const inv = buildShellInvocation("dir", "cmd", "win32", {})

    expect(inv.file).toBe("cmd.exe")
  })

  it("явный выбор bash уважается на любой платформе", () => {
    expect(buildShellInvocation("echo hi", "bash", "win32", {}).file).toBe("bash")
    expect(buildShellInvocation("echo hi", "bash", "linux", {}).file).toBe("bash")
  })

  it("на не-Windows powershell зовётся как pwsh (кроссплатформенное имя)", () => {
    expect(buildShellInvocation("echo hi", "powershell", "linux", {}).file).toBe("pwsh")
  })
})

describe("buildBashTool", () => {
  it("схема требует command и предлагает выбор оболочки", () => {
    const tool = buildBashTool()

    expect(tool.name).toBe(BASH_TOOL_NAME)
    expect(tool.inputSchema.required).toEqual(["command"])
    const props = tool.inputSchema.properties as Record<string, { enum?: string[] }>
    expect(props.shell.enum).toContain("powershell")
    expect(props.shell.enum).toContain("cmd")
    expect(props.command).toBeDefined()
  })

  it("описание называет Windows: модель должна знать, что там тоже работает", () => {
    expect(buildBashTool().description).toMatch(/Windows/)
  })
})

describe("runCommand", () => {
  it("выполняет команду и возвращает stdout с кодом возврата", async () => {
    const out = await runCommand(
      { command: "echo hub-console-ok" },
      { allowedDirectories: [tmp], dirsEnforced: true },
    )

    expect(out).toContain("hub-console-ok")
    expect(out).toContain("код возврата 0")
  })

  it("ненулевой код возврата виден в ответе, а не теряется", async () => {
    const out = await runCommand({ command: "exit 3" }, { allowedDirectories: [tmp], dirsEnforced: true })

    expect(out).toContain("код возврата 3")
  })

  it("stderr отдаётся отдельным блоком", async () => {
    const out = await runCommand(
      { command: "echo problem 1>&2" },
      { allowedDirectories: [tmp], dirsEnforced: true },
    )

    expect(out).toContain("--- stderr ---")
    expect(out).toContain("problem")
  })

  it("cwd вне разрешённых директорий блокируется, пока галочка стоит", async () => {
    // Иначе консоль стала бы обходом ограничения по директориям: команду можно
    // было бы запустить в любой точке диска.
    await expect(
      runCommand(
        { command: "echo hi", cwd: path.join(tmp, "..") },
        { allowedDirectories: [path.join(tmp, "hub-allowed-only")], dirsEnforced: true },
      ),
    ).rejects.toThrow(/вне разрешённых директорий/)
  })

  it("снятая галочка директорий снимает и проверку cwd", async () => {
    const out = await runCommand(
      { command: "echo anywhere", cwd: tmp },
      { allowedDirectories: [path.join(tmp, "hub-allowed-only")], dirsEnforced: false },
    )

    expect(out).toContain("anywhere")
  })

  it("таймаут прерывает зависшую команду и сообщает об этом", async () => {
    const out = await runCommand(
      { command: "sleep 30", timeout_ms: 1000 },
      { allowedDirectories: [tmp], dirsEnforced: true },
    )

    expect(out).toContain("ПРЕРВАНО по таймауту")
  }, 20_000)

  it("пустая команда отклоняется", async () => {
    await expect(runCommand({ command: "   " }, { allowedDirectories: [tmp], dirsEnforced: true })).rejects.toThrow(
      /требуется непустой параметр/,
    )
  })

  it("неизвестная оболочка отклоняется до запуска процесса", async () => {
    await expect(
      runCommand({ command: "echo hi", shell: "fish" /* contract-cast: частичное поле «shell» стенда: сценарий читает лишь его часть */ as never }, { allowedDirectories: [tmp], dirsEnforced: true }),
    ).rejects.toThrow(/shell должен быть одним из/)
  })

  it("по умолчанию cwd = первая разрешённая директория", async () => {
    const out = await runCommand({ command: "pwd" }, { allowedDirectories: [tmp], dirsEnforced: true })

    // На macOS /tmp — симлинк на /private/tmp, поэтому сверяем базовое имя.
    expect(out).toContain(path.basename(tmp))
  })
})
