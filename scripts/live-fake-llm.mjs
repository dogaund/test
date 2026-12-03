/**
 * Живой стенд для ручной проверки через чат/UI (не участвует в сборке).
 *
 * OpenAI-совместимый сервер: отдаёт финальный JSON-отчёт и заголовки
 * x-ratelimit-*, чтобы на реальном прогоне были видны пейсинг (Н9),
 * обучение лимитов из заголовков (§2.5) и журнал переключений.
 *
 *   node scripts/live-fake-llm.mjs [порт] [rpm]
 */
import http from "node:http"

const port = Number(process.argv[2] ?? 4010)
const rpm = Number(process.argv[3] ?? 3)

let served = 0
const windowStart = Date.now()

const server = http.createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(404).end()
    return
  }
  let body = ""
  req.on("data", (c) => (body += c))
  req.on("end", () => {
    served++
    const remaining = Math.max(0, rpm - served)
    const resetS = Math.max(1, 60 - Math.floor((Date.now() - windowStart) / 1000))

    // Модели — для discover-models.
    if (req.url?.includes("/models")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "live-model" }] }))
      return
    }

    const report = JSON.stringify({
      summary: `живой прогон: обработан запрос #${served}`,
      steps: [{ id: "step-1", status: "done", note: "выполнено на фейковом провайдере" }],
    })

    res.writeHead(200, {
      "content-type": "application/json",
      "x-ratelimit-limit-requests": String(rpm),
      "x-ratelimit-remaining-requests": String(remaining),
      "x-ratelimit-reset-requests": `${resetS}s`,
    })
    res.end(
      JSON.stringify({
        id: `chatcmpl-live-${served}`,
        object: "chat.completion",
        model: "live-model",
        choices: [{ index: 0, message: { role: "assistant", content: report }, finish_reason: "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
      }),
    )
  })
})

server.listen(port, "127.0.0.1", () => {
  console.log(`[v0] live fake LLM на http://127.0.0.1:${port} (rpm=${rpm})`)
})
