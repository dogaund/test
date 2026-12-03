/**
 * ТЗ-3 (B11): встроенный инструмент пакетных правок apply_patch
 * (соответствие Codex CLI / Cursor).
 *
 * Проверяются оба диалекта (Codex V4A и unified diff), атомарность
 * (любая ошибка ДО первой записи на диск), допуск по пробелам при
 * позиционировании ханков, границы allowedDirectories и интеграция с
 * классификаторами записи (classifyWriteCall / isReadOnlyCall / isWebWrite).
 */
import { describe, it, expect } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { applyPatch, parsePatch, planPatch, buildApplyPatchTool, formatPatchRanges, APPLY_PATCH_TOOL_NAME } from "../lib/mcp-hub/apply-patch-tool"
import { PreExecutionError } from "../lib/mcp-hub/pre-execution-error"
import { classifyWriteCall, patchHeaderPaths } from "../lib/mcp-hub/delegate/file-edits"
import { isReadOnlyCall } from "../lib/mcp-hub/agent/classify"
import { staleFileReads } from "../lib/mcp-hub/agent/file-observations"
import type { ChatMessage } from "../lib/mcp-hub/delegate/llm-client"

/* ----------------------------- in-memory IO ----------------------------- */

function memoryIO(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial))
  const reads: string[] = []
  const writes: string[] = []
  return {
    files, reads, writes,
    io: {
      read: (p: string) => { reads.push(p); const text = files.get(p); if (text === undefined) throw new Error("ENOENT"); return text },
      exists: (p: string) => files.has(p),
      realpath: (p: string) => p,
      write: (p: string, content: string) => { writes.push(p); files.set(p, content) },
      remove: (p: string) => { writes.push(p); files.delete(p) },
    },
  }
}

const opts = (root: string, io: ReturnType<typeof memoryIO>["io"]) => ({ allowedDirectories: [root], dirsEnforced: true, io })

/* -------------------------------- тесты -------------------------------- */

describe("ТЗ-3 (B11): parsePatch — оба диалекта", () => {
  it("Codex V4A: Update File + Move to, Add File, Delete File", () => {
    const operations = parsePatch([
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "*** Move to: src/b.ts",
      "@@",
      " old line",
      "-removed",
      "+added",
      "*** Add File: new.ts",
      "+first",
      "+second",
      "*** Delete File: gone.ts",
      "*** End Patch",
    ].join("\n"))
    expect(operations).toEqual([
      { kind: "update", path: "src/a.ts", moveTo: "src/b.ts", hunks: [{ oldLines: ["old line", "removed"], newLines: ["old line", "added"], oldKinds: ["ctx", "del"], newKinds: ["ctx", "ins"] }] },
      { kind: "add", path: "new.ts", lines: ["first", "second"] },
      { kind: "delete", path: "gone.ts" },
    ])
  })

  it("unified diff: --- a/ +++ b/ с ханками @@ -l,s +l,s @@", () => {
    const operations = parsePatch([
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,3 +1,3 @@",
      " context",
      "-old",
      "+new",
    ].join("\n"))
    expect(operations).toEqual([
      { kind: "update", path: "foo.ts", hunks: [{ oldLines: ["context", "old"], newLines: ["context", "new"], oldKinds: ["ctx", "del"], newKinds: ["ctx", "ins"], oldStart: 1, oldCount: 3 }] },
    ])
  })

  it("unified diff: /dev/null — добавление и удаление файла", () => {
    const operations = parsePatch([
      "--- /dev/null",
      "+++ b/created.ts",
      "@@ -0,0 +1,1 @@",
      "+hello",
      "--- a/removed.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-bye",
    ].join("\n"))
    expect(operations[0]).toEqual({ kind: "add", path: "created.ts", lines: ["hello"] })
    expect(operations[1]).toEqual({ kind: "delete", path: "removed.ts" })
  })

  it("пустой и битый патч — PreExecutionError", () => {
    expect(() => parsePatch("")).toThrow(PreExecutionError)
    expect(() => parsePatch("+++ без пары")).toThrow(PreExecutionError)
    expect(() => parsePatch("какой-то текст без операций")).toThrow(PreExecutionError)
  })
})

describe("ТЗ-3 (B11): applyPatch — атомарность и диалекты", () => {
  it("патч Codex (Update + Add + Delete в одном вызове) атомарно меняет все три файла", () => {
    const root = "/ws"
    const mem = memoryIO({
      [path.join(root, "a.ts")]: "one\ntwo\nthree\n",
      [path.join(root, "gone.log")]: "bye\n",
    })
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.ts",
      "@@",
      " one",
      "-two",
      "+TWO",
      "*** Add File: created.txt",
      "+новый файл",
      "*** Delete File: gone.log",
      "*** End Patch",
    ].join("\n")
    const result = applyPatch({ patch }, opts(root, mem.io))
    expect(result.files.map(f => f.action).sort()).toEqual(["added", "deleted", "updated"])
    expect(mem.files.get(path.join(root, "a.ts"))).toBe("one\nTWO\nthree\n")
    expect(mem.files.get(path.join(root, "created.txt"))).toBe("новый файл\n")
    expect(mem.files.has(path.join(root, "gone.log"))).toBe(false)
  })

  it("ARCH7 7.1: диапазоны правки в новом файле — по ханкам со сдвигом (замена post-patch-status)", () => {
    const root = "/ws"
    const lines = Array.from({ length: 12 }, (_, i) => `l${i + 1}`)
    const mem = memoryIO({ [path.join(root, "r.ts")]: lines.join("\n") + "\n" })
    const patch = [
      "*** Begin Patch",
      "*** Update File: r.ts",
      "@@",
      " l2",
      "-l3",
      "+L3a",
      "+L3b",
      " l4",
      "@@",
      " l9",
      "-l10",
      " l11",
      "*** Add File: n.ts",
      "+x",
      "+y",
      "*** End Patch",
    ].join("\n")
    const result = applyPatch({ patch }, opts(root, mem.io))
    const updated = result.files.find(f => f.action === "updated")!
    // Ханк 1: строки 2..5 нового файла (l2, L3a, L3b, l4); ханк 2 сдвинут на +1: l9..l11 → 10..11.
    expect(updated.ranges).toEqual([[2, 5], [10, 11]])
    expect(result.files.find(f => f.action === "added")!.ranges).toEqual([[1, 2]])
    expect(formatPatchRanges(updated.ranges)).toBe("строки 2–5, 10–11")
    expect(formatPatchRanges([[7, 6]])).toBe("удаление перед строкой 7")
    expect(formatPatchRanges([[3, 3], [7, 6]])).toBe("строки 3; удаление перед строкой 7")
    expect(formatPatchRanges([])).toBe("")
  })

  it("unified diff с CRLF-файлом сохраняет CRLF", () => {
    const root = "/ws"
    const mem = memoryIO({ [path.join(root, "foo.ts")]: "alpha\r\nbeta\r\ngamma\r\n" })
    const patch = [
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,3 +1,3 @@",
      " alpha",
      "-beta",
      "+BETA",
      " gamma",
    ].join("\n")
    applyPatch({ patch }, opts(root, mem.io))
    expect(mem.files.get(path.join(root, "foo.ts"))).toBe("alpha\r\nBETA\r\ngamma\r\n")
  })

  it("ханк с неточным отступом находится единственным образом и применяется с отступом файла (ТЗ-4 N-03)", () => {
    const root = "/ws"
    const mem = memoryIO({ [path.join(root, "code.py")]: "def f():\n    return 1\n" })
    const patch = [
      "*** Begin Patch",
      "*** Update File: code.py",
      "@@",
      " def f():",
      "-  return 1",
      "+  return 2",
      "*** End Patch",
    ].join("\n")
    applyPatch({ patch }, opts(root, mem.io))
    // N-03: дельта ведущего отступа (4−2) переносится на вставку — индентация
    // окружающего блока не ломается (раньше вставлялось «как есть»: 2 пробела).
    expect(mem.files.get(path.join(root, "code.py"))).toBe("def f():\n    return 2\n")
  })

  it("неоднозначный ханк (2 вхождения) — PreExecutionError, НИ ОДИН файл пакета не изменён", () => {
    const root = "/ws"
    const mem = memoryIO({
      [path.join(root, "dup.ts")]: "same()\nsame()\n",
      [path.join(root, "other.ts")]: "x\n",
    })
    const patch = [
      "*** Begin Patch",
      "*** Update File: dup.ts",
      "@@",
      "-same()",
      "+changed()",
      "*** Update File: other.ts",
      "@@",
      " x",
      "-x",
      "+y",
      "*** End Patch",
    ].join("\n")
    expect(() => applyPatch({ patch }, opts(root, mem.io))).toThrow(/неоднозначный|не найден/i)
    expect(mem.writes).toEqual([]) // записи не было вовсе
    expect(mem.files.get(path.join(root, "other.ts"))).toBe("x\n")
    expect(mem.files.get(path.join(root, "dup.ts"))).toBe("same()\nsame()\n")
  })

  it("несовпадение ханка — PreExecutionError до записи", () => {
    const root = "/ws"
    const mem = memoryIO({ [path.join(root, "a.ts")]: "one\ntwo\n" })
    const patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n-nope\n+yes\n*** End Patch\n"
    expect(() => applyPatch({ patch }, opts(root, mem.io))).toThrow(PreExecutionError)
    expect(mem.writes).toEqual([])
  })

  it("путь вне allowedDirectories (../../etc/passwd) — PreExecutionError до чтения/записи", () => {
    const root = "/ws"
    const mem = memoryIO({ [path.join(root, "a.ts")]: "x\n" })
    for (const outside of ["../../etc/passwd", "/etc/passwd"]) {
      const patch = `*** Begin Patch\n*** Update File: ${outside}\n@@\n-x\n+y\n*** End Patch\n`
      expect(() => applyPatch({ patch }, opts(root, mem.io))).toThrow(PreExecutionError)
      const addPatch = `*** Begin Patch\n*** Add File: ${outside}\n+x\n*** End Patch\n`
      expect(() => applyPatch({ patch: addPatch }, opts(root, mem.io))).toThrow(PreExecutionError)
    }
    expect(mem.reads).toEqual([])
    expect(mem.writes).toEqual([])
  })

  it("cwd вне разрешённых корней отклоняется; cwd внутри — относительные пути от него", () => {
    const root = "/ws"
    const sub = path.join(root, "sub")
    const mem = memoryIO({ [path.join(sub, "a.ts")]: "one\n" })
    const patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n-one\n+1\n*** End Patch\n"
    applyPatch({ patch, cwd: sub }, opts(root, mem.io))
    expect(mem.files.get(path.join(sub, "a.ts"))).toBe("1\n")
    expect(() => applyPatch({ patch, cwd: "/etc" }, opts(root, mem.io))).toThrow(PreExecutionError)
  })

  it("схема инструмента: имя apply_patch, required [patch], опциональный cwd", () => {
    const tool = buildApplyPatchTool()
    expect(tool.name).toBe(APPLY_PATCH_TOOL_NAME)
    expect(tool.name).toBe("apply_patch")
    expect((tool.inputSchema as { required?: string[] }).required).toEqual(["patch"])
    expect(Object.keys((tool.inputSchema as { properties: Record<string, unknown> }).properties)).toEqual(["patch", "cwd"])
  })
})

describe("ТЗ-3 (B11): классификаторы видят пути внутри патча", () => {
  const codexPatch = "*** Begin Patch\n*** Update File: src/App.tsx\n@@\n-a\n+b\n*** Add File: new.css\n+x\n*** Delete File: old.ts\n*** End Patch\n"
  const unifiedPatch = "--- a/src/index.html\n+++ b/src/index.html\n@@ -1,1 +1,1 @@\n-a\n+b\n"

  it("patchHeaderPaths извлекает пути обоих диалектов", () => {
    expect(patchHeaderPaths(codexPatch)).toEqual(["src/App.tsx", "new.css", "old.ts"])
    expect(patchHeaderPaths(unifiedPatch)).toEqual(["src/index.html"])
  })

  it("classifyWriteCall(apply_patch) — запись со snapshot-откатом по путям патча", () => {
    const write = classifyWriteCall("apply_patch", { patch: codexPatch })
    expect(write).not.toBeNull()
    expect(write!.rollback).toBe("snapshot")
    expect(write!.paths).toEqual(["src/App.tsx", "new.css", "old.ts"])
    // через call_tool — развёртка работает
    const wrapped = classifyWriteCall("call_tool", { name: "apply_patch", arguments: { patch: codexPatch } })
    expect(wrapped!.paths).toEqual(["src/App.tsx", "new.css", "old.ts"])
    // apply_patch — не чтение (режим плана блокируется)
    expect(isReadOnlyCall({ name: "apply_patch", arguments: { patch: codexPatch } })).toBe(false)
  })

  it("staleFileReads: чтение файла, затем apply_patch его правящий — чтение устаревает", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "правь" },
      { role: "assistant", content: "", toolCalls: [{ id: "r1", name: "fs__read_file", arguments: { path: "src/App.tsx" } }] },
      { role: "tool", content: "содержимое", toolCallId: "r1", toolName: "fs__read_file" },
      { role: "assistant", content: "", toolCalls: [{ id: "w1", name: "apply_patch", arguments: { patch: codexPatch } }] },
      { role: "tool", content: "Патч применён", toolCallId: "w1", toolName: "apply_patch" },
      { role: "assistant", content: "готово" },
    ]
    const stale = staleFileReads(messages)
    expect(stale.size).toBe(1)
    expect([...stale.values()][0]).toContain("src/App.tsx")
  })

  it("isWebWrite распознаёт веб-файлы в патче (см. также agent-tool-guards)", async () => {
    const { isWebWrite } = await import("../lib/mcp-hub/agent/session")
    expect(isWebWrite("apply_patch", JSON.stringify({ patch: codexPatch }))).toBe(true)
    expect(isWebWrite("apply_patch", JSON.stringify({ patch: unifiedPatch }))).toBe(true)
  })
})

describe("ТЗ-3 (B11): planPatch — транзакционность на реальной ФС", () => {
  it("многофайловый патч на диске: все проверки до записи, файлы меняются только после плана", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "c6-apply-"))
    try {
      fs.writeFileSync(path.join(root, "a.ts"), "one\ntwo\n")
      fs.writeFileSync(path.join(root, "b.ts"), "x\n")
      const operations = parsePatch("*** Begin Patch\n*** Update File: a.ts\n@@\n-one\n+1\n*** Update File: b.ts\n@@\n-x\n+y\n*** End Patch\n")
      const planned = planPatch(operations, { cwd: root, allowedDirectories: [root], dirsEnforced: true })
      expect(planned.map(f => f.absolute)).toEqual([path.join(root, "a.ts"), path.join(root, "b.ts")])
      // план рассчитан, но диск ещё не тронут
      expect(fs.readFileSync(path.join(root, "a.ts"), "utf8")).toBe("one\ntwo\n")
      for (const file of planned) fs.writeFileSync(file.target, file.content ?? "")
      expect(fs.readFileSync(path.join(root, "a.ts"), "utf8")).toBe("1\ntwo\n")
      expect(fs.readFileSync(path.join(root, "b.ts"), "utf8")).toBe("y\n")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
