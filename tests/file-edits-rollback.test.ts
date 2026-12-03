/**
 * Покрытие ДЕ25 «Журнал правок файлов, дифф и откат» — пункты 2, 3, 4, 6
 * чек-листа проверки.
 *
 * Изоляция как в delegate-persistence.test.ts: временный кэш-каталог через env
 * MCP_HUB_CACHE_DIR (getCacheDir читает его на каждом вызове, без кэширования),
 * плюс отдельный временный каталог под «рабочие» файлы. Рабочая
 * .mcp-hub-cache/ не трогается.
 */

import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  detectWriteTarget,
  diffLines,
  splitLines,
  pushJournalEntry,
  journalPaths,
  rollbackHint,
  type FileEditEntry,
} from "@/lib/mcp-hub/delegate/file-edits"
import { SnapshotStore } from "@/lib/mcp-hub/delegate/snapshot-store"

// --- Изоляция ---------------------------------------------------------------

const cleanups: Array<() => void> = []
const prevCacheDir = process.env.MCP_HUB_CACHE_DIR

afterEach(() => {
  for (const c of cleanups.splice(0)) {
    try {
      c()
    } catch {
      // best-effort
    }
  }
  if (prevCacheDir === undefined) delete process.env.MCP_HUB_CACHE_DIR
  else process.env.MCP_HUB_CACHE_DIR = prevCacheDir
})

/** Временный кэш хаба + рабочий каталог; оба удаляются в afterEach. */
function makeSandbox(): { store: SnapshotStore; workDir: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "de25-"))
  const cacheDir = path.join(base, "cache")
  const workDir = path.join(base, "work")
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })
  process.env.MCP_HUB_CACHE_DIR = cacheDir
  cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }))
  return { store: new SnapshotStore(), workDir }
}

function writeFile(dir: string, name: string, text: string): string {
  const p = path.join(dir, name)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text, "utf8")
  return p
}

// ---------------------------------------------------------------------------
// 2. Юнит detectWriteTarget
// ---------------------------------------------------------------------------

describe("ДЕ25 §2 — detectWriteTarget", () => {
  it("узнаёт write-инструменты по имени независимо от регистра и префикса сервера", () => {
    for (const name of [
      "write_file",
      "Edit",
      "filesystem__create_file",
      "apply_patch",
      "str_replace_editor__patch",
      "delete_file",
      "move_file",
      "rename",
      "mkdir",
    ]) {
      expect(detectWriteTarget(name, { path: "/tmp/a.txt" }), name).toEqual({ path: "/tmp/a.txt" })
    }
  })

  it("не считает write-вызовом читающие инструменты", () => {
    for (const name of ["read_file", "list_directory", "search_files", "git_log", "get_console_logs"]) {
      expect(detectWriteTarget(name, { path: "/tmp/a.txt" }), name).toBeNull()
    }
  })

  it("достаёт путь из любого поддерживаемого ключа аргументов", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["/a/1", { path: "/a/1" }],
      ["/a/2", { file: "/a/2" }],
      ["/a/3", { file_path: "/a/3" }],
      ["/a/4", { filePath: "/a/4" }],
      ["/a/5", { filename: "/a/5" }],
      ["/a/6", { target: "/a/6" }],
      ["/a/7", { dest: "/a/7" }],
      ["/a/8", { destination: "/a/8" }],
    ]
    for (const [expected, args] of cases) {
      expect(detectWriteTarget("write_file", args)).toEqual({ path: expected })
    }
  })

  it("возвращает null без аргументов, без пути и на пустой строке", () => {
    expect(detectWriteTarget("write_file", undefined)).toBeNull()
    expect(detectWriteTarget("write_file", { content: "нет пути" })).toBeNull()
    expect(detectWriteTarget("write_file", { path: "   " })).toBeNull()
    expect(detectWriteTarget("", { path: "/a" })).toBeNull()
  })

  it("обрезает пробелы вокруг пути", () => {
    expect(detectWriteTarget("write_file", { path: "  /a/b.txt \n" })).toEqual({ path: "/a/b.txt" })
  })
})

// ---------------------------------------------------------------------------
// 3. Юнит построчного диффа
// ---------------------------------------------------------------------------

describe("ДЕ25 §3 — построчный дифф", () => {
  it("splitLines не создаёт фантомную строку из завершающего перевода строки", () => {
    expect(splitLines("")).toEqual([])
    expect(splitLines("a\n")).toEqual(["a"])
    expect(splitLines("a\nb\n")).toEqual(["a", "b"])
    // Пустая строка в конце значима, только если переводов строки два.
    expect(splitLines("a\n\n")).toEqual(["a", ""])
  })

  it("одинаковое содержимое даёт нулевой дифф с корректными байтами", () => {
    const text = "строка один\nстрока два\n"
    const d = diffLines(text, text)
    expect(d.hunks).toEqual([])
    expect(d.bytesBaseline).toBe(Buffer.byteLength(text, "utf8"))
    expect(d.bytesFinal).toBe(d.bytesBaseline)
  })

  it("replace: замена одной строки — один ханк, а не delete+insert", () => {
    const d = diffLines("a\nb\nc\n", "a\nB\nc\n")
    expect(d.hunks).toEqual([{ kind: "replace", line: 2, before: "b", after: "B" }])
  })

  it("insert: вставка строк не задевает соседние", () => {
    const d = diffLines("a\nc\n", "a\nb1\nb2\nc\n")
    expect(d.hunks).toEqual([
      { kind: "insert", line: 2, after: "b1" },
      { kind: "insert", line: 3, after: "b2" },
    ])
  })

  it("delete: удаление строк помечено номерами baseline", () => {
    const d = diffLines("a\nb\nc\nd\n", "a\nd\n")
    expect(d.hunks).toEqual([
      { kind: "delete", line: 2, before: "b" },
      { kind: "delete", line: 3, before: "c" },
    ])
  })

  it("многострочная замена в середине большого файла", () => {
    const head = Array.from({ length: 50 }, (_, i) => `h${i}`)
    const tail = Array.from({ length: 50 }, (_, i) => `t${i}`)
    const before = [...head, "x1", "x2", ...tail].join("\n") + "\n"
    const after = [...head, "y1", "y2", ...tail].join("\n") + "\n"
    const d = diffLines(before, after)
    expect(d.hunks).toEqual([
      { kind: "replace", line: 51, before: "x1", after: "y1" },
      { kind: "replace", line: 52, before: "x2", after: "y2" },
    ])
  })

  it("новый файл: пустой baseline даёт только insert и нулевые байты baseline", () => {
    const d = diffLines("", "первая\nвторая\n")
    expect(d.hunks).toEqual([
      { kind: "insert", line: 1, after: "первая" },
      { kind: "insert", line: 2, after: "вторая" },
    ])
    expect(d.bytesBaseline).toBe(0)
    expect(d.bytesFinal).toBeGreaterThan(0)
  })

  it("полное удаление содержимого даёт только delete", () => {
    const d = diffLines("одна\nдва\n", "")
    expect(d.hunks.every((h) => h.kind === "delete")).toBe(true)
    expect(d.hunks).toHaveLength(2)
    expect(d.bytesFinal).toBe(0)
  })

  it("байты считаются в UTF-8, а не в символах", () => {
    const d = diffLines("", "ё\n")
    // «ё» — 2 байта, перевод строки — 1.
    expect(d.bytesFinal).toBe(3)
  })

  it("список ханков подрезается по cap с признаком truncated", () => {
    const before = Array.from({ length: 40 }, (_, i) => `a${i}`).join("\n") + "\n"
    const after = Array.from({ length: 40 }, (_, i) => `b${i}`).join("\n") + "\n"
    const d = diffLines(before, after, 5)
    expect(d.hunks).toHaveLength(5)
    expect(d.truncated).toBe(true)
    // По умолчанию cap заметно выше — 40 замен помещаются целиком.
    const full = diffLines(before, after)
    expect(full.hunks).toHaveLength(40)
    expect(full.truncated).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// 4. Откат на реальной ФС во временном каталоге
// ---------------------------------------------------------------------------

describe("ДЕ25 §4 — откат к baseline", () => {
  it("existedBefore=true → файл восстановлен байт-в-байт", () => {
    const { store, workDir } = makeSandbox()
    const abs = writeFile(workDir, "a.txt", "исходное\n")

    store.capture("t1", "a.txt", abs)
    fs.writeFileSync(abs, "испорчено воркером\n", "utf8")
    store.diffAgainstBaseline("t1", "a.txt", abs)

    expect(store.restore("t1", "a.txt", abs)).toBe("restored")
    expect(fs.readFileSync(abs, "utf8")).toBe("исходное\n")
  })

  it("existedBefore=false → откат удаляет созданный файл", () => {
    const { store, workDir } = makeSandbox()
    const abs = path.join(workDir, "new.txt")

    store.capture("t1", "new.txt", abs)
    fs.writeFileSync(abs, "создано воркером\n", "utf8")
    store.diffAgainstBaseline("t1", "new.txt", abs)

    expect(store.restore("t1", "new.txt", abs)).toBe("restored")
    expect(fs.existsSync(abs)).toBe(false)
  })

  it("изменён снаружи после нас → откат пропущен, чужая работа сохранена", () => {
    const { store, workDir } = makeSandbox()
    const abs = writeFile(workDir, "a.txt", "исходное\n")

    store.capture("t1", "a.txt", abs)
    fs.writeFileSync(abs, "правка воркера\n", "utf8")
    store.diffAgainstBaseline("t1", "a.txt", abs)

    // Кто-то третий переписал файл после завершения задачи.
    const outside = "правка человека\n"
    fs.writeFileSync(abs, outside, "utf8")
    fs.utimesSync(abs, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000))

    expect(store.restore("t1", "a.txt", abs)).toBe("skipped_changed_externally")
    expect(fs.readFileSync(abs, "utf8")).toBe(outside)
  })

  it("КЛЮЧЕВОЙ КЕЙС: несколько правок одного файла → откат к ПЕРВОМУ baseline", () => {
    const { store, workDir } = makeSandbox()
    const abs = writeFile(workDir, "a.txt", "версия 0\n")

    // Три последовательные правки, каждая пытается снять baseline.
    store.capture("t1", "a.txt", abs)
    fs.writeFileSync(abs, "версия 1\n", "utf8")
    store.capture("t1", "a.txt", abs)
    fs.writeFileSync(abs, "версия 2\n", "utf8")
    store.capture("t1", "a.txt", abs)
    fs.writeFileSync(abs, "версия 3\n", "utf8")
    store.diffAgainstBaseline("t1", "a.txt", abs)

    expect(store.list("t1")).toHaveLength(1)
    expect(store.restore("t1", "a.txt", abs)).toBe("restored")
    expect(fs.readFileSync(abs, "utf8")).toBe("версия 0\n")
  })

  it("нелокальный путь (удалённый MCP) → capture помечает local=false, откат unavailable", () => {
    const { store } = makeSandbox()
    const entry = store.capture("t1", "/remote/x.txt", null)
    expect(entry.local).toBe(false)
    expect(store.restore("t1", "/remote/x.txt", null)).toBe("unavailable")
  })

  it("нет снапшота вообще → unavailable, файл не тронут", () => {
    const { store, workDir } = makeSandbox()
    const abs = writeFile(workDir, "a.txt", "нетронуто\n")
    expect(store.restore("t-нет", "a.txt", abs)).toBe("unavailable")
    expect(fs.readFileSync(abs, "utf8")).toBe("нетронуто\n")
  })

  it("baseline крупнее лимита не сохраняется, откат честно unavailable", () => {
    const { store, workDir } = makeSandbox()
    const abs = path.join(workDir, "big.bin")
    fs.writeFileSync(abs, Buffer.alloc((8 * 1024 * 1024) + 1, 7))

    const entry = store.capture("t1", "big.bin", abs)
    expect(entry.existedBefore).toBe(true)
    expect(entry.baselineRef).toBeNull()
    expect(store.restore("t1", "big.bin", abs)).toBe("unavailable")
  })

  it("дифф считается против baseline, а не против промежуточного состояния", () => {
    const { store, workDir } = makeSandbox()
    const abs = writeFile(workDir, "a.txt", "a\nb\nc\n")

    store.capture("t1", "a.txt", abs)
    fs.writeFileSync(abs, "a\nX\nc\n", "utf8")
    store.capture("t1", "a.txt", abs)
    fs.writeFileSync(abs, "a\nY\nc\n", "utf8")

    const d = store.diffAgainstBaseline("t1", "a.txt", abs)
    expect(d?.hunks).toEqual([{ kind: "replace", line: 2, before: "b", after: "Y" }])
  })

  it("baseline изолирован по задачам: две задачи не перетирают точку возврата", () => {
    const { store, workDir } = makeSandbox()
    const abs = writeFile(workDir, "shared.txt", "общее 0\n")

    store.capture("t1", "shared.txt", abs)
    fs.writeFileSync(abs, "общее 1\n", "utf8")
    store.capture("t2", "shared.txt", abs)
    fs.writeFileSync(abs, "общее 2\n", "utf8")

    // t2 откатывает к тому, что видел он сам.
    expect(store.restore("t2", "shared.txt", abs)).toBe("restored")
    expect(fs.readFileSync(abs, "utf8")).toBe("общее 1\n")
    // t1 по-прежнему помнит своё исходное состояние.
    expect(store.restore("t1", "shared.txt", abs)).toBe("restored")
    expect(fs.readFileSync(abs, "utf8")).toBe("общее 0\n")
  })
})

// ---------------------------------------------------------------------------
// 6. Идемпотентность и вытеснение снапшотов
// ---------------------------------------------------------------------------

describe("ДЕ25 §6 — идемпотентность и вытеснение", () => {
  it("повторный откат идемпотентен: результат тот же, содержимое не портится", () => {
    const { store, workDir } = makeSandbox()
    const abs = writeFile(workDir, "a.txt", "исходное\n")

    store.capture("t1", "a.txt", abs)
    fs.writeFileSync(abs, "правка\n", "utf8")
    store.diffAgainstBaseline("t1", "a.txt", abs)

    expect(store.restore("t1", "a.txt", abs)).toBe("restored")
    expect(store.isRestored("t1", "a.txt")).toBe(true)
    // Второй и третий вызовы не должны ни падать, ни менять файл.
    expect(store.restore("t1", "a.txt", abs)).toBe("restored")
    expect(store.restore("t1", "a.txt", abs)).toBe("restored")
    expect(fs.readFileSync(abs, "utf8")).toBe("исходное\n")
  })

  it("повторное удаление созданного файла тоже идемпотентно", () => {
    const { store, workDir } = makeSandbox()
    const abs = path.join(workDir, "new.txt")
    store.capture("t1", "new.txt", abs)
    fs.writeFileSync(abs, "создано\n", "utf8")

    expect(store.restore("t1", "new.txt", abs)).toBe("restored")
    expect(store.restore("t1", "new.txt", abs)).toBe("restored")
    expect(fs.existsSync(abs)).toBe(false)
  })

  it("после вытеснения задачи снапшотов нет → откат недоступен", () => {
    const { store, workDir } = makeSandbox()
    const abs = writeFile(workDir, "a.txt", "исходное\n")

    store.capture("t1", "a.txt", abs)
    fs.writeFileSync(abs, "правка\n", "utf8")
    expect(store.has("t1", "a.txt")).toBe(true)

    store.evict("t1")

    expect(store.has("t1", "a.txt")).toBe(false)
    expect(store.list("t1")).toEqual([])
    expect(store.restore("t1", "a.txt", abs)).toBe("unavailable")
    // Файл остаётся с правкой — откатывать нечем, и мы это честно сообщаем.
    expect(fs.readFileSync(abs, "utf8")).toBe("правка\n")
  })

  it("evict без снапшотов не падает", () => {
    const { store } = makeSandbox()
    expect(() => store.evict("нет-такой")).not.toThrow()
  })

  it("снапшоты живут внутри кэш-каталога хаба, а не рядом с рабочим файлом", () => {
    const { store, workDir } = makeSandbox()
    const abs = writeFile(workDir, "a.txt", "исходное\n")
    store.capture("t1", "a.txt", abs)

    const cacheDir = process.env.MCP_HUB_CACHE_DIR as string
    expect(fs.existsSync(path.join(cacheDir, "snapshots"))).toBe(true)
    // В рабочем каталоге не появилось ничего, кроме самого файла.
    expect(fs.readdirSync(workDir)).toEqual(["a.txt"])
  })
})

// ---------------------------------------------------------------------------
// Журнал правок и подсказка отката
// ---------------------------------------------------------------------------

describe("ДЕ25 — журнал правок", () => {
  const entry = (path: string, i: number): FileEditEntry => ({
    tool: "write_file",
    path,
    ok: true,
    iteration: i,
    ts: 1000 + i,
    snapshot: "captured",
  })

  it("соблюдает cap, вытесняя самые старые записи", () => {
    const journal: FileEditEntry[] = []
    for (let i = 0; i < 100 + 25; i++) pushJournalEntry(journal, entry(`f${i}.ts`, i))

    expect(journal).toHaveLength(100)
    // Осталась последняя запись, ушла самая первая.
    expect(journal[journal.length - 1].path).toBe(`f${100 + 24}.ts`)
    expect(journal[0].path).toBe("f25.ts")
  })

  it("journalPaths даёт уникальные пути в порядке первого касания", () => {
    const journal: FileEditEntry[] = []
    pushJournalEntry(journal, entry("b.ts", 1))
    pushJournalEntry(journal, entry("a.ts", 2))
    pushJournalEntry(journal, entry("b.ts", 3))
    pushJournalEntry(journal, entry("c.ts", 4))
    pushJournalEntry(journal, entry("a.ts", 5))

    expect(journalPaths(journal)).toEqual(["b.ts", "a.ts", "c.ts"])
  })

  it("подсказка отката содержит имя инструмента и REST-путь задачи", () => {
    const hint = rollbackHint("task-42")
    expect(hint.tool).toBe("rollback_edits")
    expect(hint.args).toEqual({ taskId: "task-42" })
    expect(hint.rest).toBe("POST /api/delegate/tasks/task-42/rollback")
  })
})
