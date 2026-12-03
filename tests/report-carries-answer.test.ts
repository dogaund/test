/**
 * Д75: summary обязан содержать САМ ОТВЕТ, а не рассказ о работе.
 *
 * Живой повод — замер пула 5 авг. 2026. У семейства gpt-oss знание было 3/3 при
 * протоколе 1—2/3: модель произносила верный ответ в ходе работы, но в отчёт
 * писала мета-сводку. Подлинные провалы из журнала:
 *   gpt-oss-120b en/tool: «Found the secret code for box "omega" in boxes.txt
 *                          file» — самого кода в отчёте нет;
 *   gpt-oss-20b  ru/json: «Сумма и слово не подтверждены».
 * Причина не в незнании, а в формулировке схемы: «краткий итог» просит ИТОГ
 * РАБОТЫ, и модель послушно описывала работу.
 *
 * Оговорка о силе проверок. Правка сама по себе — текст промпта, поэтому здесь
 * проверяется ДОСТАВКА контракта до провайдера и поведение ре-промпта, но не
 * послушание живых моделей: его показывает только замер на проводе. Проверки
 * ниже стерегут от молчаливой потери требований при будущих правках промпта.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  cleanups.splice(0).forEach((c) => c())
  await Promise.all(servers.splice(0).map((s) => s.stop()))
})

function harness(seed: ProviderOpts[]): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  servers.push(s)
  return s
}

/** Склейка всех системных сообщений запроса — контракт живёт именно в них. */
function systemText(body: Record<string, unknown>): string {
  const msgs = (body.messages ?? []) as Array<{ role?: string; content?: string }>
  return msgs
    .filter((m) => m.role === "system")
    .map((m) => m.content ?? "")
    .join("\n")
}

/** Склейка сообщений роли user — фидбек ре-промпта приходит туда. */
function userText(body: Record<string, unknown>): string {
  const msgs = (body.messages ?? []) as Array<{ role?: string; content?: string }>
  return msgs
    .filter((m) => m.role === "user")
    .map((m) => m.content ?? "")
    .join("\n")
}

describe("Д75: отчёт несёт сам ответ", () => {
  it("контракт про ответ в summary доходит до провайдера", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("Париж") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "Назови столицу Франции." })
    expect(res.status).toBe("done")

    const sys = systemText(s.requests[0].body)
    // Требование сформулировано положительно: ответ должен быть В summary.
    // Без флага /s: он требует target es2018+, а проект собирается под более
    // ранний. [\s\S] даёт тот же охват переносов строк и переносимо.
    expect(sys).toMatch(/summary[\s\S]*СОДЕРЖАТЬ САМ ОТВЕТ/)
    // И отдельно — запрет подмены ответа сообщением о его получении: именно так
    // выглядели живые провалы, поэтому запрет проверяем самостоятельным условием.
    expect(sys).toContain("НЕЛЬЗЯ вместо ответа писать, что он получен")
  })

  it("схема больше не просит «краткий итог» — формулировка, породившая дефект", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("Париж") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    await h.service.callDelegate({ task: "Назови столицу Франции." })

    const sys = systemText(s.requests[0].body)
    // Возврат прежней формулировки вернул бы и дефект: «итог» модели читают как
    // «итог работы». Стережём именно её отсутствие.
    expect(sys).not.toContain("краткий итог")
    expect(sys).toMatch(/САМ РЕЗУЛЬТАТ задачи/)
  })

  it("ре-промпт после прозы требует перенести ответ дословно", async () => {
    const s = await server()
    // Первый ответ — проза с верным ответом внутри, но без JSON. Это ровно тот
    // случай, где ответ и терялся: модель знала «Париж», а в отчёт писала сводку.
    s.enqueue({ kind: "text", text: "Пользователь спрашивает про столицу. Ответ: Париж." })
    s.enqueue({ kind: "text", text: finalReport("Париж") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "Назови столицу Франции." })

    expect(res.status).toBe("done")
    expect(s.completionCount).toBe(2)
    // Во втором запросе фидбек обязан требовать переноса ответа, а не только
    // валидного JSON: без этого модель отдаёт корректный по форме пустой отчёт.
    const feedback = userText(s.requests[1].body)
    expect(feedback).toContain("перенеси в summary дословно")
  })
})
