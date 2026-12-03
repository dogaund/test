/**
 * ДЕ26: политика безопасности инструментов и допуск записи для воркеров.
 *
 * Тесты держат два разных инварианта:
 *  1) инструменты, исполняющие произвольный код, недоступны никому;
 *  2) воркер получает только те write-инструменты, для которых откат реален.
 *
 * Отдельно проверяется отсутствие ложных срабатываний на реальном каталоге:
 * запрет по образцу имени экономит нас от устаревшего списка, но ценой риска
 * зацепить безобидный инструмент — этот риск и измеряется ниже.
 */
import { existsSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { classifyToolSafety } from "@/lib/mcp-hub/tool-safety"
import { filterWriteToolsForWorker, WORKER_WRITE_ALLOWLIST } from "@/lib/mcp-hub/delegate/file-edits"

/** Живой каталог инструментов хаба; отсутствует — часть проверок пропускаем. */
function loadCatalog(): Record<string, { tools?: Array<{ name: string; description?: string }> }> | null {
  try {
    return JSON.parse(readFileSync(".mcp-hub/cache/server-tools.json", "utf8"))
  } catch {
    return null
  }
}

describe("classifyToolSafety: запуск произвольного кода", () => {
  it("блокирует shell серены", () => {
    const v = classifyToolSafety("serena", "execute_shell_command")
    expect(v.blocked).toBe(true)
  })

  it("блокирует исполнение JS в странице", () => {
    expect(classifyToolSafety("chrome-devtools", "evaluate_script").blocked).toBe(true)
    expect(classifyToolSafety("playwright", "browser_evaluate").blocked).toBe(true)
  })

  it.each(["exec", "run_script", "run_command_raw", "spawn_process", "open_terminal", "bash_run"])(
    "блокирует незнакомое имя %s — политика fail-closed",
    (name) => {
      expect(classifyToolSafety("unknown-server", name).blocked).toBe(true)
    },
  )

  it("ловит нейтральное имя по описанию: запись может прятаться за mode", () => {
    const v = classifyToolSafety("x", "helper", "Execute an arbitrary shell command in the workspace")
    expect(v.blocked).toBe(true)
  })

  it.each([
    "read_file",
    "write_file",
    "edit_file",
    "search_files",
    "find_symbol",
    "get_file_info",
    "git_commit",
    "file_manager",
    "refactor_batch",
    "directory",
  ])("не трогает безобидный %s", (name) => {
    expect(classifyToolSafety("x", name).blocked).toBe(false)
  })

  it("run_command блокируется без исключений: имя не даёт поблажки", () => {
    expect(classifyToolSafety("hub", "run_command").blocked).toBe(true)
  })
})

describe("classifyToolSafety на коммитящейся фикстуре каталога", () => {
  // Аудит тестов ARCH4 (§2): раньше тест читал ЖИВОЙ каталог
  // .mcp-hub/cache/server-tools.json и при его отсутствии молча возвращался
  // (pass при нуле assertions — воспроизведено отрицательным контролем с
  // --expect.requireAssertions). Теперь: санитизированная фикстура
  // коммитится, ожидаемые списки разрешённого/отклонённого — независимые.
  const fixture = JSON.parse(readFileSync("tests/fixtures/server-tools-catalog.json", "utf8")) as Record<string, { tools?: Array<{ name: string; description?: string }> }>

  it("полная фиксация: блокируется ровно ожидаемый список запуска кода, безобидные не тронуты", () => {
    const blocked: string[] = []
    let total = 0
    for (const [srv, v] of Object.entries(fixture)) {
      for (const t of v.tools ?? []) {
        total++
        if (classifyToolSafety(srv, t.name, t.description).blocked) blocked.push(`${srv}__${t.name}`)
      }
    }
    // Каталог фикстуры не пуст — проверка не вырождена.
    expect(total).toBeGreaterThan(20)
    // НЕЗАВИСИМЫЙ ожидаемый список отклонённых инструментов (fail-closed
    // политика: запуск произвольного кода недоступен никому).
    expect(blocked).toEqual([
      "serena__execute_shell_command",
      "chrome-devtools__evaluate_script",
      "playwright__browser_evaluate",
      "unknown-server__exec",
      "unknown-server__run_script",
      "unknown-server__spawn_process",
      "unknown-server__helper",
    ])
  })

  it("независимый список разрешённых: чтения/записи/браузер без кода не блокируются", () => {
    const allowed = [
      "serena__find_symbol",
      "serena__replace_symbol_body",
      "serena__read_file",
      "filesystem__write_file",
      "filesystem__edit_file",
      "filesystem__search_files",
      "filesystem__get_file_info",
      "chrome-devtools__navigate_page",
      "chrome-devtools__take_screenshot",
      "playwright__browser_navigate",
      "playwright__browser_snapshot",
      "git__git_commit",
      "git__git_diff",
      "unknown-server__file_manager",
      "unknown-server__directory",
      "unknown-server__get_file_info",
    ]
    for (const full of allowed) {
      const [srv, ...rest] = full.split("__")
      const tool = rest.join("__")
      const entry = fixture[srv]?.tools?.find(t => t.name === tool)
      expect(classifyToolSafety(srv, tool, entry?.description).blocked, `${full} не должен блокироваться`).toBe(false)
    }
  })
})

describe("classifyToolSafety на живом каталоге (опциональная диагностика)", () => {
  // Реальный каталог — НЕ замена фикстуре: явный skip с причиной, когда
  // кэша нет (чистый прогон тестов из установочного пакета).
  it("ложных срабатываний на живых данных нет — только запуск кода", ctx => {
    if (!existsSync(".mcp-hub/cache/server-tools.json")) ctx.skip("живой каталог .mcp-hub/cache/server-tools.json отсутствует — диагностика пропущена (фикстура выше проверяет политику независимо)")
    const cat = loadCatalog()
    if (!cat || !Object.values(cat).some(v => (v.tools ?? []).length > 0)) ctx.skip("живой каталог пуст — диагностика пропущена")
    const blocked: string[] = []
    let total = 0
    for (const [srv, v] of Object.entries(cat!)) {
      for (const t of v.tools ?? []) {
        total++
        if (classifyToolSafety(srv, t.name, t.description).blocked) blocked.push(`${srv}__${t.name}`)
      }
    }
    expect(total, "живой каталог пуст — проверять нечего").toBeGreaterThan(0)
    for (const name of blocked) {
      expect(name).toMatch(/shell|exec|eval|spawn|bash|command|script|process|terminal|run_/i)
    }
  })
})

describe("filterWriteToolsForWorker", () => {
  const def = (name: string) => ({ name })

  it("оставляет однофайловые записи с явным путём", () => {
    const r = filterWriteToolsForWorker(WORKER_WRITE_ALLOWLIST.map((n) => def(`filesystem__${n}`)))
    expect(r.dropped).toEqual([])
    expect(r.defs).toHaveLength(WORKER_WRITE_ALLOWLIST.length)
  })

  it("убирает правки с неизвестным заранее набором файлов", () => {
    const r = filterWriteToolsForWorker([
      def("serena__rename_symbol"),
      def("serena__replace_in_files"),
      def("serena__safe_delete_symbol"),
      def("zen__refactor_batch"),
      def("zen__stashRestore"),
      def("git__git_checkout"),
    ])
    expect(r.defs).toEqual([])
    expect(r.dropped).toHaveLength(6)
  })

  it("не мешает читающим инструментам: обходной путь через поиск остаётся", () => {
    const reads = [
      def("serena__find_symbol"),
      def("serena__find_referencing_symbols"),
      def("filesystem__read_file"),
      def("git__git_diff"),
    ]
    const r = filterWriteToolsForWorker(reads)
    expect(r.defs).toEqual(reads)
    expect(r.dropped).toEqual([])
  })

  it("не зависит от алиаса префикса: zen__ и zenith-mcp__ трактуются одинаково", () => {
    expect(filterWriteToolsForWorker([def("zen__write_file")]).dropped).toEqual([])
    expect(filterWriteToolsForWorker([def("zenith-mcp__write_file")]).dropped).toEqual([])
    expect(filterWriteToolsForWorker([def("zen__refactor_batch")]).dropped).toHaveLength(1)
  })

  it("незнакомый write-инструмент отсеивается, а не проходит молча", () => {
    const r = filterWriteToolsForWorker([def("newserver__apply_migration")])
    expect(r.dropped).toEqual(["newserver__apply_migration"])
  })

  it("консоль не выдаётся воркеру и учитывается отдельно от правок", () => {
    const r = filterWriteToolsForWorker([
      def("serena__execute_shell_command"),
      def("chrome-devtools__evaluate_script"),
      def("filesystem__write_file"),
    ])
    // Причины разные, поэтому и списки разные: одно — «нельзя откатить»,
    // другое — «нельзя контролировать вообще».
    expect(r.droppedUnsafe).toEqual([
      "serena__execute_shell_command",
      "chrome-devtools__evaluate_script",
    ])
    expect(r.dropped).toEqual([])
    expect(r.defs.map((d) => d.name)).toEqual(["filesystem__write_file"])
  })

  it("нейтральное имя с описанием запуска команд тоже не проходит", () => {
    const r = filterWriteToolsForWorker([
      { name: "newserver__task_runner", description: "Execute an arbitrary shell command" },
    ])
    expect(r.droppedUnsafe).toEqual(["newserver__task_runner"])
  })
})

// ARCH5 §4.1: «область действия запрета» (source-grep manager.ts / worker.ts)
// перенесена в scripts/check-architecture-guards.mjs (правило R13-structural-pins).
