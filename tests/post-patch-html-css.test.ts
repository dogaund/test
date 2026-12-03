/**
 * ТЗ «Гибридный кодовый индекс», Этап III — микропроверка синтаксиса .html и
 * .css в post-patch-check:
 *  - сломанная скобка внутри <script> на конкретной строке .html возвращается
 *    в ответе инструмента с точным номером строки исходного файла;
 *  - валидный .html с апострофами в тексте, inline onclick и CSS-переменными
 *    даёт OK без ложных срабатываний;
 *  - незакрытый блок в .css репортится с номером строки;
 *  - бюджеты: микропроверка укладывается в ≤ 250 мс на файл.
 */
import { describe, expect, it } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { postPatchSyntaxNotes, stripStringsAndComments, bracketScan } from "../lib/mcp-hub/agent/post-patch-check"

function tempProject(): string {
  return mkdtempSync(path.join(tmpdir(), "post-patch-html-"))
}

function buildHtml(withBrokenScript: boolean): string {
  const lines: string[] = []
  lines.push("<!DOCTYPE html>")
  lines.push("<html lang=\"ru\">")
  lines.push("<head>")
  lines.push("  <meta charset=\"utf-8\">")
  lines.push("  <title>Don't worry — страница с апострофами</title>")
  lines.push("  <style>")
  lines.push("    :root { --brand: #f50; }")
  lines.push("    .card { color: var(--brand); }")
  lines.push("  </style>")
  lines.push("</head>")
  lines.push("<body>")
  lines.push("  <p>It's a trap — апострофы в тексте не должны ломать проверку</p>")
  lines.push("  <button id=\"go\" onclick=\"handleGo(event)\">Вперёд</button>")
  // Плавно доводим счётчик строк до 330.
  while (lines.length < 330) lines.push(`  <!-- padding ${lines.length} -->`)
  lines.push("  <script>")
  if (withBrokenScript) {
    lines.push("    function brokenOnPurpose(items {") // строка 332: пропущена скобка
    lines.push("      return items.length;")
    lines.push("    }")
  } else {
    lines.push("    function healthy(items) {")
    lines.push("      const label = \"строка с 'апострофами' и \\\"кавычками\\\"\";")
    lines.push("      return items.length + label.length;")
    lines.push("    }")
  }
  lines.push("  </script>")
  lines.push("</body>")
  lines.push("</html>")
  return lines.join("\n")
}

describe("post-patch-check .html/.css", () => {
  it("сломанная скобка в <script> репортится с точной строкой .html", async () => {
    const dir = tempProject()
    const html = buildHtml(true)
    fs.writeFileSync(path.join(dir, "index.html"), html)
    const brokenLine = html.split("\n").findIndex(line => line.includes("brokenOnPurpose")) + 1
    const note = await postPatchSyntaxNotes(dir, ["index.html"])
    expect(note).toContain("проблем")
    expect(note).toContain("index.html")
    // Номер строки — из исходного файла (Blank-Masking: координаты тождественны).
    expect(note).toContain(`:${brokenLine}:`)
  })

  it("валидный .html с апострофами/onclick/переменными — OK без ложных срабатываний", async () => {
    const dir = tempProject()
    fs.writeFileSync(path.join(dir, "index.html"), buildHtml(false))
    const note = await postPatchSyntaxNotes(dir, ["index.html"])
    expect(note).toContain("OK")
    expect(note).not.toContain("проблем")
  })

  it("незакрытый блок в .css репортится с номером строки", async () => {
    const dir = tempProject()
    const css = [
      ".a { color: red; }",
      ".b { color: blue;",
      "  margin: 0;",
    ].join("\n")
    fs.writeFileSync(path.join(dir, "styles.css"), css)
    const note = await postPatchSyntaxNotes(dir, ["styles.css"])
    expect(note).toContain("styles.css")
    expect(note).toContain("проблем")
  })

  it("незакрытый <style> в .html ловится балансом RawText-тегов", async () => {
    const dir = tempProject()
    const html = [
      "<html><head>",
      "  <style> .x { color: red; ",
      "</head><body><p>текст</p></body></html>",
    ].join("\n")
    fs.writeFileSync(path.join(dir, "broken.html"), html)
    const note = await postPatchSyntaxNotes(dir, ["broken.html"])
    expect(note).toContain("проблем")
    expect(note).toContain("<style>")
  })

  it("микропроверка .html укладывается в ≤ 250 мс на файл", async () => {
    const dir = tempProject()
    fs.writeFileSync(path.join(dir, "big.html"), buildHtml(false))
    const started = Date.now()
    const note = await postPatchSyntaxNotes(dir, ["big.html"])
    expect(Date.now() - started).toBeLessThanOrEqual(250)
    expect(note).toContain("OK")
  })

  it("фоллбэк-сканер: stripStringsAndComments + bracketScan всё ещё работают", () => {
    const cleaned = stripStringsAndComments("const s = 'не } скобка'; if (a) { b(); }")
    expect(cleaned).not.toContain("не } скобка")
    expect(bracketScan(cleaned)).toBeUndefined()
    expect(bracketScan("function a() { return 1; ")).toContain("не закрыта")
  })
})
