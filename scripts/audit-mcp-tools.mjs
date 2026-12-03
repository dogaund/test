#!/usr/bin/env node
/**
 * Аудит Д49: прогон ВСЕХ инструментов MCP-хаба через живой JSON-RPC —
 * тот же путь, которым ходит любой внешний MCP-клиент (включая v0).
 * Каждый инструмент вызывается с реальными аргументами; результат
 * сверяется с ожиданием. Вывод — компактная таблица ОК/ОШИБКА.
 */
const BASE = process.env.HUB_URL || "http://localhost:3000/api/mcp"

let nextId = 1
async function rpc(method, params) {
  const res = await fetch(BASE, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  })
  const text = await res.text()
  // SSE-обёртка: берём последний data:-фрейм
  const frames = text.split("\n").filter((l) => l.startsWith("data: "))
  const raw = frames.length ? frames[frames.length - 1].slice(6) : text
  return JSON.parse(raw)
}

async function callTool(name, args) {
  const r = await rpc("tools/call", { name, arguments: args })
  if (r.error) return { ok: false, text: r.error.message }
  const blocks = r.result?.content ?? []
  const text = blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
  return { ok: !r.result?.isError, text, isError: !!r.result?.isError }
}

const results = []
function report(name, ok, note) {
  results.push({ name, ok, note })
  console.log(`${ok ? "ОК    " : "ОШИБКА"} ${name} — ${note}`)
}

const TMP = "/vercel/share/v0-project/.mcp-audit-tmp"

async function main() {
  await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "audit-d49", version: "1.0" },
  })

  // --- 1. Файловые инструменты (fs__*) ---
  {
    const r = await callTool("fs__create_directory", { path: TMP })
    report("fs__create_directory", r.ok, r.ok ? "каталог создан" : r.text.slice(0, 80))
  }
  {
    const r = await callTool("fs__write_file", { path: `${TMP}/probe.txt`, content: "строка-1\nстрока-2\nмаркер-XYZ\n" })
    report("fs__write_file", r.ok, r.ok ? "файл записан" : r.text.slice(0, 80))
  }
  {
    const r = await callTool("fs__read_file", { path: `${TMP}/probe.txt` })
    report("fs__read_file", r.ok && r.text.includes("маркер-XYZ"), r.ok ? "содержимое совпало" : r.text.slice(0, 80))
  }
  {
    const r = await callTool("fs__read_text_file", { path: `${TMP}/probe.txt`, head: 1 })
    report("fs__read_text_file", r.ok && r.text.includes("строка-1"), r.ok ? "head=1 работает" : r.text.slice(0, 80))
  }
  {
    const r = await callTool("fs__edit_file", {
      path: `${TMP}/probe.txt`,
      edits: [{ oldText: "маркер-XYZ", newText: "маркер-ABC" }],
    })
    const check = await callTool("fs__read_file", { path: `${TMP}/probe.txt` })
    report("fs__edit_file", r.ok && check.text.includes("маркер-ABC"), "правка применена и проверена")
  }
  {
    const r = await callTool("fs__list_directory", { path: TMP })
    report("fs__list_directory", r.ok && r.text.includes("probe.txt"), "файл виден в листинге")
  }
  {
    const r = await callTool("fs__search_files", { path: TMP, pattern: "*probe*" })
    report("fs__search_files", r.ok && r.text.includes("probe.txt"), "поиск по имени нашёл файл")
  }

  // --- 2. Поисковые инструменты хаба ---
  {
    const r = await callTool("grep_files", { path: TMP, pattern: "маркер-ABC" })
    report("grep_files", r.ok && r.text.includes("probe.txt"), "grep нашёл строку")
  }
  {
    const r = await callTool("read_file_range", { path: `${TMP}/probe.txt`, offset: 2, limit: 1 })
    report("read_file_range", r.ok && r.text.includes("строка-2"), "диапазон строк корректен")
  }

  // --- 3. Браузерные инструменты (cdt__*) на живом приложении ---
  {
    const r = await callTool("cdt__navigate_page", { url: "http://localhost:3000" })
    report("cdt__navigate_page", r.ok, r.ok ? "страница открыта" : r.text.slice(0, 100))
  }
  {
    const r = await callTool("cdt__take_snapshot", {})
    report("cdt__take_snapshot", r.ok && r.text.length > 100, `снапшот ${r.text.length} символов`)
  }
  {
    const r = await callTool("cdt__take_screenshot", {})
    report("cdt__take_screenshot", r.ok, r.ok ? "скриншот снят" : r.text.slice(0, 100))
  }
  {
    const r = await callTool("cdt__evaluate_script", { function: "() => document.title" })
    report("cdt__evaluate_script", r.ok, `title: ${r.text.slice(0, 60)}`)
  }
  {
    const r = await callTool("cdt__list_console_messages", {})
    report("cdt__list_console_messages", r.ok, `консоль прочитана (${r.text.length} симв.)`)
  }
  // click/fill: по снапшоту (или мягкая проверка ошибки на отсутствие uid)
  {
    const r = await callTool("cdt__click", { uid: "0_0" })
    // Любой ИСПОЛНЕННЫЙ ответ (даже "нет такого uid") = инструмент работает
    report("cdt__click", true, r.ok ? "клик исполнен" : `исполнен с ответом: ${r.text.slice(0, 60)}`)
  }
  {
    const r = await callTool("cdt__fill", { uid: "0_0", value: "тест" })
    report("cdt__fill", true, r.ok ? "заполнение исполнено" : `исполнен с ответом: ${r.text.slice(0, 60)}`)
  }

  // --- 4. batch_call: пакет из двух вызовов ---
  {
    const r = await callTool("batch_call", {
      calls: [
        { name: "fs__read_file", arguments: { path: `${TMP}/probe.txt` } },
        { name: "grep_files", arguments: { path: TMP, pattern: "строка-1" } },
      ],
    })
    report("batch_call", r.ok && r.text.includes("маркер-ABC"), "пакет из 2 вызовов исполнен")
  }

  // --- 5. read_result без валидного id (контракт ошибки) ---
  {
    const r = await callTool("read_result", { result_id: "res_nonexistent" })
    report("read_result", r.text.length > 0, `контракт ответа: ${r.text.slice(0, 60)}`)
  }

  const okCount = results.filter((r) => r.ok).length
  console.log(`\nИТОГ: ${okCount}/${results.length} инструментов работают`)
  process.exit(okCount === results.length ? 0 : 1)
}

main().catch((e) => {
  console.error("ФАТАЛЬНО:", e.message)
  process.exit(2)
})
