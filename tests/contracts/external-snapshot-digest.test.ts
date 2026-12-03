/**
 * ARCH7 §3.4 п.1, §2.3 (этап 7.6b): дайджест снимков страниц для внешнего
 * клиента — по профилю токена. guarded и read-only с economy: true получают
 * оглавление (≤ 1,5K токенов), полный снимок — в хранилище хаба, фрагмент —
 * recall {id, pattern}, плюс resource_link на архив (§7.1 (а)). trusted (и
 * guarded без economy) — снимок целиком, как до этапа.
 */
import { describe, expect, it } from "vitest"
import { ToolCallPipeline } from "@/lib/mcp-hub/pipeline/pipeline"
import { consumerProfileOf } from "@/lib/mcp-hub/pipeline/profile"
import { createExternalToken } from "@/lib/mcp-hub/external/tokens"
import type { ExternalAccessProfile } from "@/lib/mcp-hub/types"
import { ExternalSessionRegistry } from "@/lib/mcp-hub/external/sessions"
import { ExternalApprovalQueue } from "@/lib/mcp-hub/external/approvals"
import { ExternalMcpDriver } from "@/lib/mcp-hub/external/driver"
import { recallPatternText } from "@/lib/mcp-hub/result-store"
import { fakeHubPort, textOf } from "../helpers/fake-hub-port"

const DIR = "/work/proj"

/** Снимок доступности страницы: заголовки, ориентиры, кнопки с uid и много текста. */
function bigSnapshot(): string {
  const lines = ['uid=1_0 RootWebArea "Новости"', '  uid=1_1 heading "Главное за день" level="1"', '  uid=1_2 navigation "Меню"', '    uid=1_3 link "Вход"', '    uid=1_4 button "Поиск"']
  for (let i = 0; i < 1500; i++) lines.push(`    uid=2_${i} StaticText "строка новостей номер ${i} с длинным текстом для объёма снимка"`)
  lines.push('  uid=3_0 textbox "Комментарий"')
  return lines.join("\n")
}

async function snapshotVia(access: ExternalAccessProfile, economy: boolean) {
  const hub = fakeHubPort()
  hub.replies.set("take_snapshot", bigSnapshot())
  // Кап хаба на снимок (8 000 символов) оглавление ≤ 1,5K токенов не режет; фейковый кап (200) здесь не нужен.
  hub.port.truncateResult = (_server, _tool, result) => result
  const pipeline = new ToolCallPipeline(hub.port)
  const token = createExternalToken({ profile: access, label: `ext-${access}`, economy })
  const sessions = new ExternalSessionRegistry()
  const key = `${token.id}|t:p1`
  sessions.open({ key, source: "token", tokenId: token.id, tokenLabel: token.label, access: token.profile, projectId: "p1" })
  const driver = new ExternalMcpDriver({
    callTool: (name, args, opts) => pipeline.run({ name, args, external: true, entry: "endpoint", signal: opts.signal, confirm: opts.confirm, onProgress: opts.onProgress }),
  }, sessions, new ExternalApprovalQueue())
  const result = await driver.call({ token, project: { id: "p1", dir: DIR, toolServers: [], permissions: {} }, sessionKey: key, name: "fs__take_snapshot", args: {} })
  return { hub, result }
}

describe("профиль токена → дайджест снимка", () => {
  it("snapshotDigest: только guarded/read-only с economy; trusted, чат, воркер и вызов без водителя — нет", () => {
    const scope = (access: ExternalAccessProfile, economy: boolean) => consumerProfileOf({ projectDir: DIR, external: { tokenId: "t", access, economy, sessionKey: "k" } })
    expect(scope("guarded", true).snapshotDigest).toBe(true)
    expect(scope("read-only", true).snapshotDigest).toBe(true)
    expect(scope("guarded", false).snapshotDigest).toBe(false)
    expect(scope("trusted", true).snapshotDigest).toBe(false)
    expect(consumerProfileOf({ projectDir: DIR }).snapshotDigest).toBe(false)
    expect(consumerProfileOf({ chatId: "c1", caller: "agent" }).snapshotDigest).toBe(false)
    expect(consumerProfileOf({ caller: "worker", dedupScope: "t1" }).snapshotDigest).toBe(false)
  })
})

describe.each<[ExternalAccessProfile, boolean]>([["guarded", true], ["read-only", true]])("%s, economy=%s: оглавление вместо снимка", (access: ExternalAccessProfile, economy: boolean) => {
  it("оглавление с ref, полный снимок в архиве, recall {id, pattern} и resource_link", async () => {
    const { hub, result } = await snapshotVia(access, economy)
    const text = textOf(result)
    expect(text).toMatch(/^\[Оглавление снимка страницы/)
    expect(text).toContain('heading h1 "Главное за день"')
    expect(text).toContain('button "Поиск" [1_4]')
    expect(text).toContain('textbox "Комментарий" [3_0]')
    expect(text).not.toContain("строка новостей номер 700")
    const id = /recall \{id:"([^"]+)", pattern/.exec(text)?.[1]
    expect(id).toBeTruthy()
    expect(hub.archive.get(id!)).toBe(bigSnapshot())
    const links = (result as { content: Array<{ type: string; uri?: string }> }).content.filter(block => block.type === "resource_link")
    expect(links.map(link => link.uri)).toContain(`mcp-hub://archive/${encodeURIComponent(id!)}`)
  })
})

describe.each<[ExternalAccessProfile, boolean]>([["trusted", true], ["trusted", false], ["guarded", false]])("%s, economy=%s: снимок как до этапа", (access: ExternalAccessProfile, economy: boolean) => {
  it("без оглавления: снимок целиком", async () => {
    const { result } = await snapshotVia(access, economy)
    const text = textOf(result)
    expect(text).not.toContain("[Оглавление снимка страницы")
    expect(text).toContain("RootWebArea")
  })
})

describe("recall {id, pattern} хаба", () => {
  it("строки с исходными номерами, без учёта регистра, с подсказкой при переполнении", () => {
    const text = ["alpha", "Beta one", "gamma", "beta two"].join("\n")
    expect(recallPatternText(text, "beta")).toBe("    2  Beta one\n    4  beta two\n\n[Совпадений с «beta»: 2; строк в результате: 4.]")
    expect(recallPatternText(text, "beta", 1)).toContain("показаны первые 1 — уточните pattern")
    expect(recallPatternText(text, "zzz")).toBe("[Совпадений с «zzz» нет (строк в результате: 4).]")
  })
})
