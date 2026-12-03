// Сбор спецификаций моделей с build.nvidia.com/{org}/{name}/modelcard.
// Только для моделей из llm-providers.json (провайдер nvidia).
// Вытаскиваем ключевые поля регэкспами из HTML, чтобы не тащить простыни текста.
import { readFileSync, writeFileSync } from "node:fs"

const cfg = JSON.parse(readFileSync("llm-providers.json", "utf8"))
const nvidia = cfg.providers.find((p) => p.id === "nvidia")
const ids = nvidia.models.map((m) => m.id)

// В URL точки внутри версии заменяются подчёркиваниями: llama-3.1 -> llama-3_1
function slugVariants(id) {
  const [org, ...rest] = id.split("/")
  const name = rest.join("/")
  const v = new Set([name, name.replace(/\./g, "_")])
  return [...v].map((n) => `https://build.nvidia.com/${org}/${n}/modelcard`)
}

function strip(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
}

function pick(text, regexes) {
  for (const re of regexes) {
    const m = text.match(re)
    if (m) return m[1].trim().slice(0, 220)
  }
  return null
}

async function fetchCard(id) {
  for (const url of slugVariants(id)) {
    try {
      const r = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(30000) })
      if (!r.ok) continue
      const html = await r.text()
      if (html.length < 5000) continue
      const t = strip(html)
      return {
        id,
        url,
        // Первый абзац описания
        description: pick(t, [/Description\s+(.{40,}?)(?:\s+This model is ready|\s+Third-Party|\s+License)/i]),
        ready_for: pick(t, [/This model is ready for ([^.]{5,80})\./i]),
        architecture: pick(t, [/(?:Network Architecture|Architecture Type)[:\s]+([^.]{5,160}?)(?:\s+(?:Total|Network|Number|Input|This))/i]),
        params: pick(t, [/Total Parameters[:\s|]+([\d.,]+\s?[BMT]\w*(?:\s*\(?[^).]{0,60}activ[^).]{0,20}\)?)?)/i, /Number of model parameters[:\s]+([^\s.]{1,40})/i]),
        context: pick(t, [/Context Length[^|:]*[|:\s]+(?:Up to\s+)?([\d.,]+\s?[KM]?\s*tokens?)/i, /Maximum context length (?:of|up to)\s+([\d.,]+\s?(?:million|[KM])?\s*tokens?)/i, /Input Context Length \(ISL\)[:\s]+([^.]{2,40})/i]),
        input_types: pick(t, [/Input Type\(?s?\)?[:\s]+([A-Za-z, ]{3,60}?)(?:\s+Input Format)/i]),
        output_types: pick(t, [/Output Type\(?s?\)?[:\s]+([A-Za-z, ]{3,60}?)(?:\s+Output Format)/i]),
        languages: pick(t, [/Supported (?:Languages|languages)(?: include)?[:\s]+([A-Za-z, ()]{10,220}?)(?:\s+(?:Best|Reasoning|License|Release|\.|Model))/i]),
        release: pick(t, [/Release Date:?\s+(?:build\.?n?vidia\.com[:\s-]*)?([A-Za-z0-9 ,/.]{6,40}?)(?:\s+via|\s+Hugging|\s+Reference)/i]),
        use_case: pick(t, [/Use Case:?\s+(?:Use Case:?\s+)?(.{30,}?)(?:\s+Release Date|\s+##)/i]),
        license: pick(t, [/(?:governed by the|Use of this model is governed by the)\s+([^.]{10,120})\./i]),
      }
    } catch { /* пробуем следующий вариант URL */ }
  }
  return { id, error: "карточка не найдена/не отдаётся" }
}

const out = []
for (const id of ids) {
  process.stderr.write(`>> ${id}\n`)
  out.push(await fetchCard(id))
}
writeFileSync("nvidia-specs.json", JSON.stringify(out, null, 1), "utf8")
const ok = out.filter((x) => !x.error).length
console.log(`готово: ${ok}/${ids.length} карточек`)
for (const x of out.filter((x) => x.error)) console.log("НЕТ:", x.id)
