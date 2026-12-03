#!/usr/bin/env node
/**
 * Обновляет снимок реестра моделей из models.dev.
 *
 *   node scripts/update-models-registry.mjs
 *
 * Тянет https://models.dev/api.json и урезает до полей, которые нужны хабу
 * (контекст, выход, vision, reasoning, reasoningOptions, tools) — 3.3 МБ
 * превращаются в ~500 КБ.
 * Снимок лежит в репозитории, поэтому обнаружение моделей работает офлайн, а
 * тесты остаются детерминированными.
 */

import { writeFileSync, statSync } from "node:fs"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = resolve(HERE, "../lib/mcp-hub/delegate/models-registry.json")
const SRC = "https://models.dev/api.json"

const res = await fetch(SRC, { signal: AbortSignal.timeout(10_000) })
if (!res.ok) {
  console.error(`НЕ ГОДНО: ${SRC} вернул HTTP ${res.status}`)
  process.exit(1)
}
const MAX_BYTES = 20 * 1024 * 1024
if (!res.body || Number(res.headers.get("content-length")) > MAX_BYTES) throw new Error("models.dev: пустой или слишком большой ответ")
const reader = res.body.getReader(), chunks = []
let bytes = 0
try {
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_BYTES) { await reader.cancel(); throw new Error("models.dev: ответ больше 20 МБ") }
    chunks.push(value)
  }
} finally { reader.releaseLock() }
const raw = JSON.parse(Buffer.concat(chunks).toString("utf8"))

const out = {}
let models = 0
for (const [pid, prov] of Object.entries(raw)) {
  const kept = {}
  for (const [mid, m] of Object.entries(prov.models ?? {})) {
    const entry = {}
    if (!m || typeof m !== "object") continue
    if (typeof m.limit?.context === "number" && Number.isFinite(m.limit.context) && m.limit.context > 0) entry.context = m.limit.context
    if (typeof m.limit?.output === "number" && Number.isFinite(m.limit.output) && m.limit.output > 0) entry.output = m.limit.output
    if ((m.modalities?.input ?? []).includes("image")) entry.vision = true
    if (typeof m.reasoning === "boolean") entry.reasoning = m.reasoning
    if (typeof m.tool_call === "boolean") entry.tools = m.tool_call
    const price = v => typeof v === "number" && Number.isFinite(v) && v >= 0
    if (price(m.cost?.input) && price(m.cost?.output)) entry.pricing = {
      inputPer1M: m.cost.input, outputPer1M: m.cost.output,
      ...(price(m.cost.cache_read) ? { cacheReadPer1M: m.cost.cache_read } : {}),
      ...(price(m.cost.cache_write) ? { cacheWritePer1M: m.cost.cache_write } : {}),
    }
    if (typeof m.interleaved === "boolean") entry.interleaved = m.interleaved
    else if (typeof m.interleaved?.field === "string") entry.interleaved = { field: m.interleaved.field }
    // Набор способов управления размышлением РАЗНЫЙ у каждой модели: у одних
    // уровни (low/medium/high), у других вообще только вкл/выкл, у третьих
    // числовой бюджет токенов. Поэтому его нельзя хардкодить в UI — тянем из
    // реестра. reasoning=true без опций означает «думает всегда, управления нет».
    const ro = Array.isArray(m.reasoning_options) ? m.reasoning_options : []
    const opts = []
    for (const o of ro) {
      if (o?.type === "effort" && Array.isArray(o.values)) {
        // В апстриме встречается мусор: у sarvam-30b/105b values = [null,"low",…].
        // Пустые значения выкидываем, иначе в UI появился бы пункт-призрак.
        const values = o.values.filter((v) => typeof v === "string" && v.trim() !== "")
        if (values.length > 0) {
          opts.push({ type: "effort", values, ...(o.default != null ? { default: o.default } : {}) })
        }
      } else if (o?.type === "budget_tokens") {
        opts.push({
          type: "budget_tokens",
          ...(typeof o.min === "number" ? { min: o.min } : {}),
          ...(typeof o.max === "number" ? { max: o.max } : {}),
          ...(o.default != null ? { default: o.default } : {}),
        })
      } else if (o?.type === "toggle") {
        opts.push({ type: "toggle", ...(o.default != null ? { default: o.default } : {}) })
      }
    }
    if (opts.length > 0) entry.reasoningOptions = opts
    if (Object.keys(entry).length > 0) {
      kept[mid] = entry
      models++
    }
  }
  if (Object.keys(kept).length > 0) out[pid] = { name: prov.name ?? pid, models: kept }
}

if (models === 0) {
  console.error("НЕ ГОДНО: реестр пуст, снимок не перезаписан")
  process.exit(1)
}

const snapshot = JSON.stringify(out)
writeFileSync(OUT, snapshot)
writeFileSync(resolve(HERE, "../lib/mcp-hub/delegate/models-registry.meta.json"), JSON.stringify({ updatedAt: new Date().toISOString(), sha256: createHash("sha256").update(snapshot).digest("hex") }))
const kb = (statSync(OUT).size / 1024).toFixed(0)
console.log(`ГОДНО: провайдеров ${Object.keys(out).length}, моделей ${models}, размер ${kb} КБ`)
