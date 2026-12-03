import { readSummaryTranscript } from "./summary-transcript"
import { describe, expect, it } from "vitest"
import type { ChatMessage } from "@/lib/mcp-hub/delegate/llm-client"
import { resolveTokenEconomy } from "@/lib/mcp-hub/agent/token-economy-settings"
import { newEconomyBudget, optimizeMessages, restoreEconomyMessages, sourceId, validateSummary } from "@/lib/mcp-hub/agent/token-economy"
import { ContextPolicy } from "@/lib/mcp-hub/agent/context-policy"
import { ContextBudget } from "@/lib/mcp-hub/agent/context-budget"
/** ТЗ-АРХ-2 (R3-policy): политика обязательна — тест строит её явно. */
const testPolicy = () => ContextPolicy(new ContextBudget({ maxContextTokens: 16000, maxOutputTokens: 1000, vision: "none", toolCalling: "native" }).snapshot(1000), {}, "economy", {})

describe("Coding Agent: экономия токенов", () => {
  it("старые настройки безопасны, а лимиты и доля сжатия нормализуются", () => {
    // ARCH7 7.6b: умолчания — через публичный резолвер (DEFAULT_TOKEN_ECONOMY больше не экспортируется).
    expect(resolveTokenEconomy()).toMatchObject({ revision: 4, preset: "standard", rules: true, summary: false, compactionEngine: "local", defaultEnabled: false, thresholdMode: "auto", cache: true })
    expect(resolveTokenEconomy({ revision: 4, summary: true, rules: false, targetPercent: 90, triggerPercent: 20, maxRequests: 999 })).toMatchObject({
      summary: true, rules: false, targetPercent: 20, triggerPercent: 20, maxRequests: 10,
    })
    // ARCH7 7.1: costMode удалён (вычисленное значение нигде не читалось).
    expect("costMode" in resolveTokenEconomy({ revision: 4 })).toBe(false)
  })

  it("ревью c4 (P0-3): новые и неполные профили получают экономию ВЫКЛЮЧЕННОЙ (ТЗ(11) «Не делать»)", () => {
    for (const raw of [undefined, {}, { revision: 1 }, { rules: false }]) {
      expect(resolveTokenEconomy(raw)).toMatchObject({ defaultEnabled: false, inTurnServerCompaction: false, compactionEngine: "local", summary: false })
    }
  })

  it("21.5: явно сохранённый выбор экономии не перезаписывается новым значением по умолчанию", () => {
    expect(resolveTokenEconomy({ revision: 4, defaultEnabled: true }).defaultEnabled).toBe(true)
    expect(resolveTokenEconomy({ revision: 4, defaultEnabled: false }).defaultEnabled).toBe(false)
    expect(resolveTokenEconomy({ revision: 4, summary: true }).summary).toBe(true)
    expect(resolveTokenEconomy({ revision: 4, compactionEngine: "provider" }).compactionEngine).toBe("provider")
  })

  it("правка 3 + ревью c4 (P0-3) + ТЗ-АРХ-4-АУДИТ P2-01: миграция не теряет фактическое поведение auto", () => {
    // 'auto' ВСЕГДА работал на исполнении как 'provider' (context-policy:
    // всё, что не 'local' → provider при поддержке) — миграция в 'local'
    // молча меняла поведение. Теперь auto → provider в любой ревизии.
    // Старый дефолт summary:true вычищается — применяется новый (false).
    expect(resolveTokenEconomy({ revision: 3, compactionEngine: "auto", summary: true, defaultEnabled: false })).toMatchObject({
      compactionEngine: "provider", summary: false, defaultEnabled: false, revision: 4,
    })
    expect(resolveTokenEconomy({ revision: 2, compactionEngine: "auto", summary: true, defaultEnabled: false, rules: false })).toMatchObject({
      compactionEngine: "provider", summary: false, defaultEnabled: false, rules: false,
    })
  })

  it("правка 3: явные не-дефолтные значения ревизии ≤3 сохраняются при миграции", () => {
    expect(resolveTokenEconomy({ revision: 3, compactionEngine: "provider", summary: false, defaultEnabled: true })).toMatchObject({
      compactionEngine: "provider", summary: false, defaultEnabled: true,
    })
  })

  it("сводка отклоняет выдуманный источник, даже если JSON имеет верную структуру", () => {
    const empty = { goal: [], constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] }
    expect(() => validateSummary(JSON.stringify({ ...empty, goal: [{ text: "Проверено", sources: ["несуществующий"], status: "done" }] }), ["real"], 1000)).toThrow()
    const valid = validateSummary(JSON.stringify({ ...empty, checks: [{ text: "Проверено", sources: ["real"], status: "done" }] }), ["real"], 1000)
    expect(valid).toContain("заявлено выполненным; требуется проверка")
    expect(valid).not.toContain("real")
    expect(valid).not.toContain("Цель:")
    const goal = validateSummary(JSON.stringify({ ...empty, goal: [{ text: "Понять возможности агента", sources: ["real"], status: "proposed" }] }), ["real"], 1000)
    expect(goal).toBe("Цель:\n- Понять возможности агента")
  })

  // ARCH5 §4.1: миграция легаси-истории → tests/context-archive-migration.test.ts

  it("ручное сжатие сохраняет закреплённые сообщения, изображения и незавершённый обмен", async () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "Закреплённое требование", economyPinned: true },
      { role: "assistant", content: "Изображение", images: [{ mimeType: "image/png", data: "AA==" }] },
      { role: "user", content: "Незавершённый запрос" },
      { role: "assistant", content: "", toolCalls: [{ id: "pending", name: "read", arguments: {} }] },
    ]
    let called = false
    const result = await optimizeMessages({
      chatId: "manual_protected", messages, tools: [], pins: [], forceSummary: true, policy: testPolicy(),
      profile: { ...resolveTokenEconomy(), rules: false, summary: true, cache: false },
      contextTokens: 16000, maxOutputTokens: 1000, budget: newEconomyBudget(),
      generate: async () => { called = true; throw new Error("Защищённая история отправлена модели") },
    })
    expect(called).toBe(false)
    expect(result.messages).toEqual(messages)
    expect(result.status).toContain("Нет завершённой истории")
  })

  it("валидная сводка уменьшает историю без удаления текущего сообщения", async () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "Инструкция" },
      { role: "user", content: "ранний запрос " + "x".repeat(5000) },
      { role: "assistant", content: "ответ " + "y".repeat(5000) },
      { role: "user", content: "ещё запрос" },
      { role: "assistant", content: "ответ" },
      { role: "user", content: "последний запрос" },
    ]
    const profile = { ...resolveTokenEconomy(), summary: true, rules: false, cache: false, keepExchanges: 2, minSourceTokens: 256 }
    let calls = 0
    const result = await optimizeMessages({
      chatId: "economy_test", messages, tools: [], profile, pins: [], contextTokens: 16000, maxOutputTokens: 256, forceSummary:true, policy: testPolicy(),
      summaryWindow: 16000, summaryOutputLimit: 1000,
      budget: newEconomyBudget(),
      generate: async (input) => {
        calls++
        const source = readSummaryTranscript(input[1].content) as Array<{id:string}>
        return {
          model: "summary-model", cost: 0,
          completion: { text: JSON.stringify({ goal: [{ text: "Выполнить ранний запрос", sources: [source[0].id], status: "unknown" }], constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] }), toolCalls: [], usage: { inputTokens: 100, outputTokens: 60 }, finishReason: "stop", timing: { ttftMs: null, genMs: null } },
        }
      },
    })
    expect(calls).toBe(1)
    expect(result.summaries).toHaveLength(1)
    expect(result.summaries[0].content).toContain("Выполнить ранний запрос")
    expect(result.summaries[0].content).not.toContain(sourceId(messages[1]))
    expect(result.summaries[0].sourceIds).toContain(sourceId(messages[1]))
    expect(result.afterSummary).toBeLessThan(result.before)
    expect(result.messages.at(-1)?.content).toBe("последний запрос")
    expect(restoreEconomyMessages(result.messages)).toEqual(messages)
  })
})
