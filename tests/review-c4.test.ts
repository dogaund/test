/**
 * Ревью tz13-c4: тесты правок, не вошедших в тематические файлы.
 *
 *  - порядок правок 4: чтения через обёртку call_tool/batch_call классифицируются
 *    по РАЗВЁРНУТОМУ вызову (isReadOnlyCall) — предвыборка/журнал/recovery;
 *  - P1 «сжатие»: механический индекс якорей в заглушке компакции (extractAnchors);
 *  - P1 «служебные заметки»: явная разметка [служебное уведомление хаба…];
 *  - P1 «длинный вывод»: обрезка MCP-результатов голова+хвост (applyExistingEconomy);
 *  - P0-2: настройки-нормализаторы agentTurnTimeoutMinutes / agentsGlobalFile.
 */
import { describe, expect, it } from "vitest"
import { isReadOnlyCall, isReadOnlyTool } from "../lib/mcp-hub/agent/classify"
import { extractAnchors, compactPhysically } from "../lib/mcp-hub/agent/physical-compaction"
import { budgetWarningNote } from "../lib/mcp-hub/agent/turn-budget"
import { resolveAgentTurnTimeoutMinutes, resolveAgentsGlobalFile } from "../lib/mcp-hub/config"
import { EDIT_NOT_FOUND_RE, singleEditArgs, buildCorrectedEditArgs, whitespaceTolerantMatch, normalizeWhitespace } from "../lib/mcp-hub/edit-tolerance"
import type { ChatMessage } from "../lib/mcp-hub/delegate/llm-client"

describe("ревью c4 (порядок 4): isReadOnlyCall — чтения через обёртку", () => {
  it("call_tool с чтением внутри — чтение (раньше считалось записью)", () => {
    const call = { name: "search_tools__call_tool", arguments: { name: "fs__read_text_file", arguments: { path: "a.ts" } } }
    expect(isReadOnlyTool("search_tools__call_tool")).toBe(false) // обёртка сама по себе — не чтение
    expect(isReadOnlyCall(call)).toBe(true) // развёрнутый вызов — чтение
  })

  it("call_tool с записью внутри — не чтение", () => {
    expect(isReadOnlyCall({ name: "call_tool", arguments: { name: "fs__write_file", arguments: { path: "a.ts", content: "x" } } })).toBe(false)
    expect(isReadOnlyCall({ name: "call_tool", arguments: { name: "fs__edit_file", arguments: { path: "a.ts" } } })).toBe(false)
  })

  it("batch_call: все внутренние чтения — чтение; одна запись внутри — не чтение", () => {
    const reads = { name: "batch_call", arguments: { calls: [
      { name: "fs__read_file", arguments: { path: "a" } },
      { name: "git__git_status", arguments: {} },
    ] } }
    expect(isReadOnlyCall(reads)).toBe(true)
    const mixed = { name: "batch_call", arguments: { calls: [
      { name: "fs__read_file", arguments: { path: "a" } },
      { name: "fs__write_file", arguments: { path: "b", content: "x" } },
    ] } }
    expect(isReadOnlyCall(mixed)).toBe(false)
  })

  it("обёртка вокруг встроенного псевдоинструмента — не чтение (своя локальная обработка)", () => {
    expect(isReadOnlyCall({ name: "call_tool", arguments: { name: "context__recall", arguments: { id: "x" } } })).toBe(false)
    expect(isReadOnlyCall({ name: "call_tool", arguments: { name: "recovery__resolve", arguments: {} } })).toBe(false)
  })

  it("прямой вызов чтения — по-прежнему чтение; malformed-обёртка — не чтение", () => {
    expect(isReadOnlyCall({ name: "fs__read_file", arguments: { path: "a" } })).toBe(true)
    expect(isReadOnlyCall({ name: "call_tool", arguments: { name: 42 } })).toBe(false)
  })
})

describe("ревью c4 (P1 «сжатие»): индекс якорей в заглушке", () => {
  it("пути, sha и строки ошибок извлекаются из убираемого текста", () => {
    const anchors = extractAnchors("Traceback (most recent call last):\n  File \"src/app.py\", line 42\nValueError: invalid literal\ncommit 0d1a2b3c4d5e6f7 done")
    expect(anchors).toContain("src/app.py")
    expect(anchors).toContain("0d1a2b3c4d5e6f7")
    expect(anchors.toLowerCase()).toContain("valueerror")
  })

  it("лимиты: не более N якорей и символов", () => {
    const many = Array.from({ length: 30 }, (_, i) => `file${i}.ts`).join("\n")
    const anchors = extractAnchors(many, { chars: 60, items: 3 })
    expect(anchors.split(";").length).toBeLessThanOrEqual(3)
    expect(anchors.length).toBeLessThanOrEqual(60)
  })

  it("без якорей — пустая строка", () => {
    expect(extractAnchors("всё хорошо, просто текст")).toBe("")
  })
})

describe("ревью c4 (P1 «служебные заметки»)", () => {
  it("заметка о бюджете явно размечена как служебная, а не просьба пользователя", () => {
    const note = budgetWarningNote(90_000, 100_000)
    expect(note).toContain("[служебное уведомление хаба")
    expect(note).toContain("не запрос пользователя")
    expect(note).toContain("10000")
  })
})

describe("ревью c4: нормализаторы новых настроек", () => {
  it("agentTurnTimeoutMinutes: положительное целое или дефолт 15", () => {
    expect(resolveAgentTurnTimeoutMinutes(45)).toBe(45)
    expect(resolveAgentTurnTimeoutMinutes(null)).toBe(15)
    expect(resolveAgentTurnTimeoutMinutes("мусор")).toBe(15)
    expect(resolveAgentTurnTimeoutMinutes(0)).toBe(15)
  })

  it("agentsGlobalFile: непустой путь или null", () => {
    expect(resolveAgentsGlobalFile("/home/z/AGENTS.md")).toBe("/home/z/AGENTS.md")
    expect(resolveAgentsGlobalFile("  ")).toBeNull()
    expect(resolveAgentsGlobalFile(null)).toBeNull()
  })
})

describe("ревью c4 (P1 «правка файлов»): допуск по пробелам для edit_file", () => {
  const file = [
    "function sum(a, b) {",
    "    return a + b;",
    "}",
    "",
    "function div(a, b) {",
    "    return a / b;",
    "}",
  ].join("\r\n") // файл с CRLF — частый источник расхождений

  it("неточная индентация и CRLF прощаются: возвращается ТОЧНЫЙ текст файла", () => {
    const sloppy = "function div(a, b) {\n  return a / b;\n}" // LF + 2 пробела вместо 4
    const exact = whitespaceTolerantMatch(file, sloppy)
    expect(exact).toBe("function div(a, b) {\r\n    return a / b;\r\n}")
  })

  it("двойные пробелы внутри строки тоже прощаются", () => {
    const exact = whitespaceTolerantMatch("const  x  =  1;\nconst y = 2;", "const x = 1;")
    expect(exact).toBe("const  x  =  1;")
  })

  it("регистр и символы НЕ прощаются; неоднозначное совпадение отклоняется", () => {
    expect(whitespaceTolerantMatch("return A + B;", "return a + b;")).toBeNull()
    const twice = "foo(1);\nfoo(2);\n"
    expect(whitespaceTolerantMatch(twice, "foo(N);".replace("N", "1"))).not.toBeNull()
    expect(whitespaceTolerantMatch("x(0);\nx(0);\n", "x(0);")).toBeNull() // два одинаковых вхождения
  })

  it("нормализация схлопывает пробельные серии с картой границ", () => {
    const normalized = normalizeWhitespace("a\t\tb\r\n\r\n  c")
    expect(normalized.text).toBe("a b c")
    expect(normalized.startAt.length).toBe(5)
    expect(normalized.endAt.length).toBe(5)
  })

  it("распознавание ошибки «заменяемый текст не найден» (en/ru + реальный server-filesystem)", () => {
    expect(EDIT_NOT_FOUND_RE.test("Error: String to replace not found in file.")).toBe(true)
    expect(EDIT_NOT_FOUND_RE.test("Search string not found")).toBe(true)
    expect(EDIT_NOT_FOUND_RE.test("oldText не найден в файле")).toBe(true)
    // ТЗ-3 (B2): штатный ответ @modelcontextprotocol/server-filesystem — раньше
    // не распознавался, и допуск по пробелам не срабатывал никогда.
    expect(EDIT_NOT_FOUND_RE.test("Error: Could not find exact match for edit:\n```ts\nreturn a / b\n```\n")).toBe(true)
    expect(EDIT_NOT_FOUND_RE.test("No exact match found")).toBe(true)
    expect(EDIT_NOT_FOUND_RE.test("Permission denied")).toBe(false)
  })

  it("ТЗ-3 (B2): singleEditArgs — обе формы одиночной правки; edits длины 0 и ≥ 2 — нет", () => {
    expect(singleEditArgs({ path: "a.ts", oldText: "x", newText: "y" })).toMatchObject({ path: "a.ts", oldText: "x", newText: "y", origin: { kind: "flat", oldKey: "oldText" } })
    expect(singleEditArgs({ file_path: "a.ts", old_text: "x", new_text: "y" })).toMatchObject({ path: "a.ts", oldText: "x", newText: "y", origin: { kind: "flat", oldKey: "old_text" } })
    expect(singleEditArgs({ path: "a.ts", old_string: "x", new_string: "y" })).toMatchObject({ origin: { kind: "flat", oldKey: "old_string" } })
    // одноэлементный массив edits — штатная схема server-filesystem
    expect(singleEditArgs({ path: "a.ts", edits: [{ oldText: "x", newText: "y" }] })).toMatchObject({ path: "a.ts", oldText: "x", newText: "y", origin: { kind: "edits", oldKey: "oldText" } })
    expect(singleEditArgs({ path: "a.ts", edits: [{ old_text: "x", new_text: "y" }] })).toMatchObject({ origin: { kind: "edits", oldKey: "old_text" } })
    // защита от повторного применения первой правки пакета
    expect(singleEditArgs({ path: "a.ts", edits: [] })).toBeNull()
    expect(singleEditArgs({ path: "a.ts", edits: [{ oldText: "x", newText: "y" }, { oldText: "p", newText: "q" }] })).toBeNull()
    expect(singleEditArgs({ path: "a.ts" })).toBeNull()
  })

  it("ТЗ-3 (B2): buildCorrectedEditArgs подставляет исправленный oldText в тот ключ и уровень", () => {
    const flat = buildCorrectedEditArgs({ path: "a.ts", dryRun: false, old_text: "x", new_text: "y" }, "ТОЧНО")
    expect(flat).toEqual({ path: "a.ts", dryRun: false, old_text: "ТОЧНО", new_text: "y" })
    const edits = buildCorrectedEditArgs({ path: "a.ts", dryRun: false, edits: [{ oldText: "x", newText: "y", dryRun: true }] }, "ТОЧНО")
    expect(edits).toEqual({ path: "a.ts", dryRun: false, edits: [{ oldText: "ТОЧНО", newText: "y", dryRun: true }] })
    expect(buildCorrectedEditArgs({ path: "a.ts", edits: [{ oldText: "x", newText: "y" }, { oldText: "p", newText: "q" }] }, "ТОЧНО")).toBeNull()
  })

  it("ТЗ-3 (B2): ведущий отступ первой строки не удваивается — замена забирает отступ файла", () => {
    const file = "    const x = 1;\n    return x;\n"
    const corrected = whitespaceTolerantMatch(file, "  const x = 1;\n  return x;")
    expect(corrected).toBe("    const x = 1;\n    return x;")
    // замена corrected → newText даёт РОВНО отступ newText, без склейки с отступом файла
    const newText = "  const x = 2;\n  return x;"
    expect(file.replace(corrected!, newText)).toBe("  const x = 2;\n  return x;\n")
  })

  it("ТЗ-3 (B2): инлайновая замена без ведущего отступа не захватывает отступ строки файла", () => {
    const file = "    const x  =  1;\n"
    const corrected = whitespaceTolerantMatch(file, "x  =  1")
    expect(corrected).toBe("x  =  1")
    expect(file.replace(corrected!, "x = 2")).toBe("    const x = 2;\n")
  })
})

describe("ТЗ-3 (B3, дефект D-03): заглушка команд на стадии commands", () => {
  function commandHistory(): ChatMessage[] {
    const output = ["$ node run-tests.mjs", "", ...Array.from({ length: 400 }, (_, i) => `test line ${i} src/utils/parser.ts`), "TypeError: Unexpected token", "commit a1b2c3d4e5f6", "[код возврата 1]"].join("\n")
    return [
      { role: "user", content: "запусти тесты" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "run_command", arguments: { command: "node run-tests.mjs" } }] },
      { role: "tool", content: output, toolCallId: "c1", toolName: "run_command" },
      { role: "assistant", content: "готово" },
      { role: "user", content: "ещё раз" },
      { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "run_command", arguments: { command: "npm test" } }] },
      { role: "tool", content: output, toolCallId: "c2", toolName: "run_command" },
      { role: "assistant", content: "второй прогон" },
      // Хвостовой обмен: вторая команда обязана выйти из защищённого хвоста,
      // иначе compactPhysically не имеет права её сжимать.
      { role: "user", content: "посмотри конфиг" },
      { role: "assistant", content: "", toolCalls: [{ id: "c3", name: "fs__read_file", arguments: { path: "a.conf" } }] },
      { role: "tool", content: "настройка=1", toolCallId: "c3", toolName: "fs__read_file" },
      { role: "assistant", content: "финал" },
    ]
  }

  it("compactPhysically сохраняет в заглушке и якоря, и evidence (раньше дубль поля content стирал якоря)", () => {
    const result = compactPhysically(commandHistory(), { limit: 1, target: 1 })
    const stubs = result.messages.filter(m => m.role === "tool" && m.content.includes("[recall:"))
    expect(stubs.length).toBe(2)
    for (const stub of stubs) {
      expect(stub.content).toContain("якоря:")
      expect(stub.content).toContain("src/utils/parser.ts")
      expect(stub.content).toContain("a1b2c3d4e5f6")
      expect(stub.content).toContain("команда")
      expect(stub.content).toContain("TypeError: Unexpected token")
    }
    expect(result.stages).toContain("commands")
  })

  it("команда через call_tool({ name: run_command }) сжимается на стадии commands с внутренними аргументами", () => {
    const messages = commandHistory()
    for (const message of messages) {
      if (message.role === "assistant" && message.toolCalls?.length) {
        message.toolCalls = message.toolCalls.map(call => ({ ...call, name: "call_tool", arguments: { name: call.name, arguments: call.arguments } }))
      }
      if (message.role === "tool") message.toolName = "call_tool"
    }
    const result = compactPhysically(messages, { limit: 1, target: 1 })
    const stubs = result.messages.filter(m => m.role === "tool" && m.content.includes("[recall:"))
    expect(stubs.length).toBe(2)
    const joined = stubs.map(stub => stub.content).join("\n---\n")
    expect(joined).toContain('команда {"command":"node run-tests.mjs"}')
    expect(joined).toContain('команда {"command":"npm test"}')
    expect(joined).toContain("якоря:")
    expect(joined).toContain("src/utils/parser.ts")
  })
})
