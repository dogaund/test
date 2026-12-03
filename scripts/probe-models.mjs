/**
 * Проба доступности моделей ЖИВЫМ вызовом.
 *
 * Зачем отдельно от каталога `/v1/models`: каталог перечислил все 31 модель, включая те,
 * что на деле не отвечают. Список из каталога — обещание, а не факт; единственная
 * надёжная проверка — послать запрос и посмотреть, что вернётся. Пробел был именно тут:
 * я собирался гонять замер по списку из конфига, ни разу не проверив, отвечают ли эти
 * имена вообще, и получил бы «0 баллов» вместо «модели нет».
 *
 * Запрос намеренно крошечный (4 токена): проба не должна съедать суточный бюджет,
 * который потом нужен на сам замер.
 */
import { readFileSync } from "node:fs"

const CFG = JSON.parse(readFileSync(new URL("../llm-providers.json", import.meta.url), "utf8"))
const providerId = process.argv[2] ?? "nvidia"
const provider = CFG.providers.find((p) => p.id === providerId)
if (!provider) {
  console.error(`провайдера "${providerId}" в конфиге нет`)
  process.exit(1)
}

const key = provider.keys?.[0]?.apiKey
const base = provider.baseUrl.replace(/\/$/, "")
const models = (provider.models ?? []).filter((m) => m.enabled !== false).map((m) => m.id)

/** Одна проба. Возвращаем и код, и текст ошибки: они различают «нет модели» и «нет квоты». */
async function probe(id) {
  const started = Date.now()
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: id, max_tokens: 4, messages: [{ role: "user", content: "ping" }] }),
      signal: AbortSignal.timeout(90_000),
    })
    const ms = Date.now() - started
    if (res.ok) {
      const j = await res.json()
      const text = j.choices?.[0]?.message?.content ?? ""
      // Пустой ответ при HTTP 200 — тоже отказ: модель есть, но как воркер бесполезна.
      return { id, ok: text.trim().length > 0, code: res.status, ms, note: text.trim() ? "" : "пустой ответ" }
    }
    const body = (await res.text()).slice(0, 160).replace(/\s+/g, " ")
    return { id, ok: false, code: res.status, ms, note: body }
  } catch (err) {
    return { id, ok: false, code: 0, ms: Date.now() - started, note: err.name === "TimeoutError" ? "таймаут 90с" : String(err.message).slice(0, 120) }
  }
}

const results = []
for (const id of models) {
  const r = await probe(id)
  results.push(r)
  const mark = r.ok ? "OK  " : "НЕТ "
  console.log(`  ${mark} ${String(r.code).padEnd(4)} ${String(r.ms + "мс").padEnd(8)} ${id}${r.note ? "  ← " + r.note : ""}`)
}

const ok = results.filter((r) => r.ok)
console.log(`\n  ИТОГО: отвечают ${ok.length} из ${results.length}`)
const dead = results.filter((r) => !r.ok)
if (dead.length) console.log(`  не отвечают: ${dead.map((r) => r.id).join(", ")}`)
