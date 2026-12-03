/**
 * ТЗ(13) H8: подбор замены stepfun-ai/step-5-preview в пуле воркеров R.
 *
 * step-5-preview: 3–8 минут на ход — непригоден как живой воркер. Владелец
 * поручил подобрать замену самому. Первый шаг — замер СКОРОСТИ генерации на
 * реальной задаче оси R (r1:en — поиск бага + JSON-ответ): каталог /v1/models
 * обещает 31 модель, но скорость и вменяемость ответа проверяются только
 * живым вызовом (тот же принцип, что в probe-models.mjs, но с генерацией,
 * а не пингом на 4 токена: воркер платит за секунды reasoning, не за пинг).
 *
 * Критерий живого воркера (из сверки): nano-omni делает задачи оси R за
 * 12–56 с. Порог отсева здесь: 180 с на маленькую задачу — кто не успел,
 * живым воркером не будет и на полном прогоне.
 *
 * Запуск: node scripts/worker-speed-probe.mjs [model1,model2,...]
 * Без аргументов — весь список кандидатов из CONF ниже.
 */
import { readFileSync } from "node:fs"
import { R_TASKS } from "./bench-r-tasks.mjs"

const CFG = JSON.parse(readFileSync(new URL("../llm-providers.json", import.meta.url), "utf8"))
const provider = CFG.providers.find((p) => p.id === "nvidia")
const key = provider.keys?.[0]?.apiKey
const base = provider.baseUrl.replace(/\/$/, "")

/** Кандидаты: универсальные модели с окном >= 100k; стражи/переводчики/мини-окна исключены. */
const CANDIDATES = [
  "stepfun-ai/step-3.7-flash",
  "minimaxai/minimax-m3",
  "z-ai/glm-5.2",
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
  "nvidia/llama-3.3-nemotron-super-49b-v1.5",
  "nvidia/nvidia-nemotron-nano-9b-v2",
  "google/diffusiongemma-26b-a4b-it",
  "mistralai/mistral-nemotron",
  "meta/llama-3.3-70b-instruct",
  "nvidia/nemotron-3-super-120b-a12b",
  "thinkingmachines/inkling",
  "poolside/laguna-xs-2.1",
  "nvidia/nemotron-3-ultra-550b-a55b",
]

const argv = process.argv.slice(2)
const models = argv.length ? argv.join(",").split(",").map((s) => s.trim()).filter(Boolean) : CANDIDATES

const TASK = R_TASKS.en[0].task // r1:en — баг в 8 строках + требование JSON {"assumption","fix"}
const MAX_TOKENS = 1500
const TIMEOUT_MS = 180_000

async function probe(id) {
  const started = Date.now()
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: id,
        max_tokens: MAX_TOKENS,
        messages: [{ role: "user", content: TASK }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const ms = Date.now() - started
    if (!res.ok) {
      const body = (await res.text()).slice(0, 140).replace(/\s+/g, " ")
      return { id, ok: false, code: res.status, ms, note: body }
    }
    const j = await res.json()
    const msg = j.choices?.[0]?.message ?? {}
    const text = String(msg.content ?? "").trim()
    const usage = j.usage ?? {}
    const hasJson = /"assumption"/.test(text) && /"fix"/.test(text)
    return {
      id,
      ok: text.length > 0,
      code: res.status,
      ms,
      hasJson,
      chars: text.length,
      outTok: usage.completion_tokens ?? 0,
      head: text.replace(/\s+/g, " ").slice(0, 90),
    }
  } catch (err) {
    return { id, ok: false, code: 0, ms: Date.now() - started, note: err.name === "TimeoutError" ? `таймаут ${TIMEOUT_MS / 1000}с` : String(err.message).slice(0, 100) }
  }
}

const results = []
for (const id of models) {
  const r = await probe(id)
  results.push(r)
  const mark = !r.ok ? "НЕТ " : r.ms > 120_000 ? "МЕДЛ" : r.hasJson ? "OK+ " : "OK  "
  console.log(`  ${mark} ${String(Math.round(r.ms / 1000) + "с").padStart(5)} ${id}${r.note ? "  ← " + r.note : r.ok ? `  [${r.chars} симв, ${r.outTok} вых.ток, JSON: ${r.hasJson ? "да" : "нет"}] ${r.head}` : ""}`)
}

const ok = results.filter((r) => r.ok)
const fast = ok.filter((r) => r.ms <= 120_000)
console.log(`\n  ИТОГО: ответили ${ok.length}/${results.length}, из них быстрее 120с: ${fast.length}`)
console.log("  Рейтинг по скорости (отвечавшие):")
for (const r of [...ok].sort((a, b) => a.ms - b.ms)) console.log(`    ${String(Math.round(r.ms / 1000) + "с").padStart(5)}  ${r.id}${r.hasJson ? "  [JSON ок]" : ""}`)
