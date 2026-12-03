/**
 * ТЗ «Гибридный кодовый индекс», Этап V — контрольный замер эффективности:
 * экономия разведочных токенов на файле > 300 строк (скелет vs полный текст),
 * латентность чтений из SQLite, время холодной/тёплой индексации.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

process.env.MCP_HUB_HOME ??= fs.mkdtempSync(path.join(os.tmpdir(), "measure-home-"))
process.env.MCP_HUB_CACHE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "measure-cache-"))

const root = fs.mkdtempSync(path.join(os.tmpdir(), "measure-proj-"))
const lines: string[] = []
lines.push("<!DOCTYPE html><html><head>")
lines.push("  <style>:root { --brand: #f50 } .btn { padding: 4px } #drawer { display: flex }</style>")
lines.push("</head><body>")
lines.push('  <form id="checkout" action="/api/checkout" method="POST">')
lines.push('    <button id="pay" class="btn" onclick="submitOrder(event)">Оплатить</button>')
lines.push("  </form>")
while (lines.length < 590) lines.push(`  <div class="row">${"x".repeat(60)}</div>`)
lines.push("  <script>")
lines.push("    async function submitOrder(e) {")
lines.push("      e.preventDefault();")
lines.push("      const r = await fetch('/api/checkout', { method: 'POST' });")
lines.push("      document.getElementById('drawer').classList.add('open');")
lines.push("      return r.json();")
lines.push("    }")
lines.push("  </script></body></html>")
fs.writeFileSync(path.join(root, "checkout.html"), lines.join("\n"))

const { codeIndexFor } = await import("../lib/mcp-hub/code-index/service")
const { estimateTextTokens } = await import("../lib/mcp-hub/agent/token-estimate")
const service = codeIndexFor(root, () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 }))

const coldStart = Date.now()
await service.ensureIndexed()
const coldMs = Date.now() - coldStart

const warmStart = Date.now()
await service.ensureIndexed()
const warmMs = Date.now() - warmStart

const readStart = Date.now()
const outline = await service.getOutline(path.join(root, "checkout.html"))
const readMs = Date.now() - readStart

const fullText = fs.readFileSync(path.join(root, "checkout.html"), "utf8")
const outlineTokens = estimateTextTokens(outline ?? "")
const fullTokens = estimateTextTokens(fullText)

console.log(`файл: ${lines.length} строк, ${fullText.length} байт`)
console.log(`холодная индексация: ${coldMs} мс; тёплая: ${warmMs} мс`)
console.log(`чтение скелета из SQLite: ${readMs} мс`)
console.log(`полный текст: ≈${fullTokens} токенов; авто-оглавление: ≈${outlineTokens} токенов`)
console.log(`снижение разведочных токенов: в ${(fullTokens / Math.max(1, outlineTokens)).toFixed(1)} раз`)
const symbolStart = Date.now()
await service.getSymbolSnippet(path.join(root, "checkout.html"), "submitOrder")
console.log(`code_symbol (точное тело): ${Date.now() - symbolStart} мс`)
await service.close()
