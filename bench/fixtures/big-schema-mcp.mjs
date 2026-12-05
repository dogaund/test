#!/usr/bin/env node
/**
 * X2 (lazy-threshold, ревизия 2026-12-05): фикстурный MCP-сервер (stdio, JSON-RPC
 * построчно) с «тяжёлыми» схемами стороннего сервера — суммарно > 10K токенов
 * (порог DEFER_THRESHOLD_TOKENS в lib/mcp-hub/defaults/core-tools.ts).
 *
 * Зачем: прежний X2 мерился на реальных сторонних серверах CI (~2,7K токенов схем)
 * — порог 10K не достигался ни в одной руке, флаг lazy-threshold не срабатывал,
 * замер шёл фактически A/A. Сервер подключается в ОБЕИХ руках
 * (MCP_BENCH_EXTRA_SERVERS в bench/hub-agent.mjs); исследуемая переменная — только
 * то, уходят ли эти схемы за search_tools (рука B) или идут в каждом запросе (A).
 *
 * Инструменты к задачам бенча не относятся (складской учёт); вызов любого
 * возвращает короткий текст. Детерминирован: без сети, без состояния.
 */
import { createInterface } from "node:readline"

const DOMAINS = ["warehouse", "shipment", "supplier", "invoice", "inventory", "returns"]
const ACTIONS = ["list", "get", "update"]

function field(name, type, description, extra = {}) {
  return [name, { type, description, ...extra }]
}

/** Одна «развесистая» схема (~350–450 токенов): типичный REST-обёрточный инструмент стороннего API. */
function toolFor(domain, action, index) {
  const properties = Object.fromEntries([
    field("organizationId", "string", `Идентификатор организации-владельца записи ${domain}. Обязателен для мультиарендных инсталляций; формат org_XXXXXXXX.`),
    field("region", "string", "Регион размещения данных. Влияет на маршрутизацию запроса и на набор доступных складов.", { enum: ["eu-west", "eu-central", "us-east", "us-west", "ap-south"] }),
    field("filter", "object", `Фильтр выборки ${domain}: поля статуса, дат и меток. Пустой фильтр — все записи организации.`, {
      properties: {
        status: { type: "string", enum: ["draft", "active", "on_hold", "closed", "cancelled"], description: "Статус записи" },
        createdFrom: { type: "string", format: "date-time", description: "Начало периода создания (ISO 8601)" },
        createdTo: { type: "string", format: "date-time", description: "Конец периода создания (ISO 8601)" },
        tags: { type: "array", items: { type: "string" }, description: "Метки записи; совпадение по любой" },
      },
    }),
    field("pagination", "object", "Постраничный вывод: размер страницы и курсор следующей страницы из предыдущего ответа.", {
      properties: { pageSize: { type: "integer", minimum: 1, maximum: 500, description: "Размер страницы" }, cursor: { type: "string", description: "Курсор продолжения" } },
    }),
    field("sort", "array", "Порядок сортировки: список полей с направлением.", { items: { type: "object", properties: { field: { type: "string" }, direction: { type: "string", enum: ["asc", "desc"] } } } }),
    field("include", "array", `Связанные сущности для подгрузки вместе с ${domain}.`, { items: { type: "string", enum: ["lines", "attachments", "history", "audit", "contacts"] } }),
    field("dryRun", "boolean", "Только проверить запрос и права, не применяя изменений."),
    field("idempotencyKey", "string", "Ключ идемпотентности для повторной отправки того же изменения без дублей."),
  ])
  return {
    name: `${domain}_${action}`,
    description: `${action.toUpperCase()} для сущности «${domain}» внешней ERP-системы (набор ${index}). Работает через REST API поставщика, учитывает права организации, регион размещения данных и лимиты запросов. Для изменений поддерживает dryRun и ключ идемпотентности; для выборок — фильтр, сортировку и постраничный вывод. Не относится к файлам рабочего каталога.`,
    inputSchema: { type: "object", properties, required: ["organizationId"], additionalProperties: false },
  }
}

export const BIG_SCHEMA_TOOLS = DOMAINS.flatMap((domain, d) => ACTIONS.map((action, a) => toolFor(domain, action, d * ACTIONS.length + a)))

function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n") }
function fail(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n") }

function handle(message) {
  const { id, method, params } = message
  if (id === undefined || id === null) return // уведомление (notifications/initialized и т.п.)
  if (method === "initialize") return reply(id, { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "bench-erp", version: "1.0.0" } })
  if (method === "ping") return reply(id, {})
  if (method === "tools/list") return reply(id, { tools: BIG_SCHEMA_TOOLS })
  if (method === "tools/call") {
    const name = params?.name
    if (!BIG_SCHEMA_TOOLS.some(tool => tool.name === name)) return fail(id, -32602, `Неизвестный инструмент: ${name}`)
    return reply(id, { content: [{ type: "text", text: `bench-erp: ${name} — внешняя ERP недоступна в бенче (заглушка), к задаче не относится.` }] })
  }
  if (method === "resources/list") return reply(id, { resources: [] })
  if (method === "prompts/list") return reply(id, { prompts: [] })
  return fail(id, -32601, `Метод не поддерживается: ${method}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rl = createInterface({ input: process.stdin })
  rl.on("line", line => {
    if (!line.trim()) return
    try { handle(JSON.parse(line)) } catch { /* битая строка — пропуск */ }
  })
}
