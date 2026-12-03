/**
 * ARCH7 §2.3, §2.6 (этап 7.4): контрактные тесты профилей токенов внешнего
 * клиента и миграции.
 *
 *  - миграция: прежний единственный токен → запись legacy с профилем trusted,
 *    новые токены — guarded, экономия выключена;
 *  - профиль токена → ConsumerProfile (confirm, экономия, зависящая от
 *    контекста клиента, неявный since);
 *  - конвейер на каждом профиле: trusted — без dedup/diff и сравнения кадров,
 *    guarded с economy — с ними; read-only — только чтения; жёсткий запрет и
 *    deny — при любом профиле; ask у guarded — водитель (подтверждение,
 *    отказ, готовый ответ MRTR), без водителя — dontAsk.
 */
import fs from "node:fs"
import path from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { ToolCallPipeline } from "@/lib/mcp-hub/pipeline/pipeline"
import { consumerProfileOf } from "@/lib/mcp-hub/pipeline/profile"
import { readOnlyCallAllowed, readOnlyDenyMessage, readOnlyToolVisible } from "@/lib/mcp-hub/pipeline/read-only"
import type { PermissionRules } from "@/lib/mcp-hub/pipeline/permissions"
import type { ConfirmAsk, ConfirmOutcome } from "@/lib/mcp-hub/pipeline/types"
import { isPreExecutionError } from "@/lib/mcp-hub/pre-execution-error"
import { browserPanelContext } from "@/lib/mcp-hub/agent/browser-panel-context"
import {
  ANONYMOUS_LOCAL_TOKEN, LEGACY_TOKEN_ID, createExternalToken, findTokenByBearer, isExternalAccessProfile, migrateAuthConfig,
  newSecret, tokenContextEconomy, updateExternalToken, validateExternalTokenInput, withPrimaryToken,
} from "@/lib/mcp-hub/external/tokens"
import { authFilePath, readConfig, settingsFilePath, writeAuth, writeExternalTokens } from "@/lib/mcp-hub/config"
import type { ExternalAccessProfile } from "@/lib/mcp-hub/types"
import { fakeHubPort, textOf, type FakeHub } from "../helpers/fake-hub-port"

const PROJECT = "/work/proj"

function externalScope(access: ExternalAccessProfile, economy = false, permissions?: PermissionRules) {
  return { caller: "mcp" as const, projectDir: PROJECT, ...(permissions ? { permissions } : {}), external: { tokenId: `tok-${access}`, access, economy, sessionKey: `tok-${access}|t:-` } }
}

async function run(hub: FakeHub, scope: ReturnType<typeof externalScope>, name: string, args?: Record<string, unknown>, confirm?: (ask: ConfirmAsk) => Promise<ConfirmOutcome>) {
  return browserPanelContext.run(scope, () =>
    new ToolCallPipeline(hub.port).run({ name, args, external: true, entry: "endpoint", ...(confirm ? { confirm } : {}) }))
}

async function denial(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    expect(isPreExecutionError(error)).toBe(true)
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error("ожидался отказ PreExecutionError")
}

describe("токены: миграция и создание (ARCH7 §2.3)", () => {
  it("прежний единственный токен становится записью legacy с профилем trusted", () => {
    const migrated = migrateAuthConfig({ enabled: true, token: "old-secret" })
    expect(migrated.enabled).toBe(true)
    expect(migrated.token).toBe("old-secret")
    expect(migrated.tokens).toEqual([{ id: LEGACY_TOKEN_ID, label: "Основной токен", token: "old-secret", profile: "trusted" }])
    // Миграция идемпотентна.
    expect(migrateAuthConfig(migrated)).toEqual(migrated)
  })

  it("нет токена — нет записей; запись без профиля читается как guarded", () => {
    expect(migrateAuthConfig({ enabled: false, token: null })).toEqual({ enabled: false, token: null })
    expect(migrateAuthConfig(undefined)).toEqual({ enabled: false, token: null })
    const odd = migrateAuthConfig({ enabled: true, token: null, tokens: [{ id: "x", label: "x", token: "s", profile: "guarded" }, { id: "x", label: "dup", token: "t", profile: "trusted" }] })
    expect(odd.tokens).toHaveLength(1)
    expect(odd.token).toBeNull()
  })

  it("новые токены создаются с профилем guarded и без экономии; можно задать проекты и серверы", () => {
    const token = createExternalToken({ label: "CI", projects: ["p1", "p1", " "], servers: ["fs"] })
    expect(token.profile).toBe("guarded")
    expect(token.economy).toBeUndefined()
    expect(token.projects).toEqual(["p1"])
    expect(token.servers).toEqual(["fs"])
    expect(token.token).toMatch(/^[0-9a-f]{48}$/)
    expect(token.id).not.toBe(LEGACY_TOKEN_ID)
    const changed = updateExternalToken(token, { profile: "read-only", economy: true, servers: [] })
    expect(changed).toMatchObject({ id: token.id, token: token.token, profile: "read-only", economy: true })
    expect(changed.servers).toBeUndefined()
  })

  it("основной токен: создаётся trusted, перегенерация меняет только его секрет", () => {
    const extra = createExternalToken()
    const created = withPrimaryToken({ enabled: true, token: null, tokens: [extra] }, false)
    const primary = created.tokens!.find(t => t.id === LEGACY_TOKEN_ID)!
    expect(primary.profile).toBe("trusted")
    expect(created.token).toBe(primary.token)
    const regenerated = withPrimaryToken(created, true)
    expect(regenerated.token).not.toBe(primary.token)
    expect(regenerated.tokens!.find(t => t.id === extra.id)!.token).toBe(extra.token)
  })

  it("Bearer ищется по всему списку; неверный и пустой заголовок — null", () => {
    const a = createExternalToken({ label: "a" })
    const b = createExternalToken({ label: "b", profile: "read-only" })
    const auth = { enabled: true, token: null, tokens: [a, b] }
    expect(findTokenByBearer(auth, `Bearer ${b.token}`)?.id).toBe(b.id)
    expect(findTokenByBearer(auth, `Bearer ${newSecret()}`)).toBeNull()
    expect(findTokenByBearer(auth, b.token)).toBeNull()
    expect(findTokenByBearer(auth, null)).toBeNull()
  })

  it("экономия, зависящая от контекста клиента: у trusted всегда выключена", () => {
    expect(tokenContextEconomy({ profile: "trusted", economy: true })).toBe(false)
    expect(tokenContextEconomy({ profile: "guarded", economy: true })).toBe(true)
    expect(tokenContextEconomy({ profile: "read-only" })).toBe(false)
    expect(ANONYMOUS_LOCAL_TOKEN.profile).toBe("trusted")
    expect(isExternalAccessProfile("guarded")).toBe(true)
    expect(isExternalAccessProfile("admin")).toBe(false)
  })

  it("проверка входа API токенов", () => {
    expect(validateExternalTokenInput({ profile: "guarded", economy: true, projects: ["p"] })).toBeNull()
    expect(validateExternalTokenInput({ profile: "root" })).toContain("profile")
    expect(validateExternalTokenInput({ economy: "yes" })).toContain("economy")
    expect(validateExternalTokenInput({ servers: [1] })).toContain("servers")
    expect(validateExternalTokenInput([])).not.toBeNull()
  })
})

describe("токены: миграция файла auth.local.json (config.ts)", () => {
  it("существующий токен → trusted; переключатель и список токенов сохраняются", () => {
    fs.mkdirSync(path.dirname(authFilePath()), { recursive: true })
    fs.writeFileSync(settingsFilePath(), "{}\n")
    fs.writeFileSync(authFilePath(), JSON.stringify({ enabled: true, token: "legacy-secret" }))
    const auth = readConfig().auth!
    expect(auth.token).toBe("legacy-secret")
    expect(auth.tokens?.[0]).toMatchObject({ id: LEGACY_TOKEN_ID, profile: "trusted", token: "legacy-secret" })

    const added = writeExternalTokens(tokens => [...tokens, createExternalToken({ label: "агент" })]).auth!
    expect(added.tokens?.map(t => t.profile)).toEqual(["trusted", "guarded"])

    const regenerated = writeAuth(true, true).auth!
    expect(regenerated.token).not.toBe("legacy-secret")
    expect(regenerated.tokens?.[0]).toMatchObject({ id: LEGACY_TOKEN_ID, profile: "trusted" })
    expect(regenerated.tokens?.[1]?.label).toBe("агент")
    const saved = JSON.parse(fs.readFileSync(authFilePath(), "utf8")) as { tokens?: unknown[] }
    expect(saved.tokens).toHaveLength(2)

    // Выключение авторизации токены не стирает (включение вернёт их).
    expect(writeAuth(false).auth?.tokens).toHaveLength(2)
  })
})

describe("профиль токена → ConsumerProfile", () => {
  it("trusted: подтверждает клиент, экономии по контексту и неявного since нет", () => {
    const profile = consumerProfileOf(externalScope("trusted", true))
    expect(profile).toMatchObject({ kind: "external", confirm: "client", contextEconomy: false, autoSince: false, externalAccess: "trusted", sessionKey: "tok-trusted|t:-" })
  })

  it("guarded: подтверждает хаб (elicit); экономия — по флагу токена", () => {
    expect(consumerProfileOf(externalScope("guarded", true))).toMatchObject({ confirm: "elicit", contextEconomy: true, autoSince: true })
    expect(consumerProfileOf(externalScope("guarded", false))).toMatchObject({ confirm: "elicit", contextEconomy: false, autoSince: false })
  })

  it("read-only: подтверждения нет (запись недоступна); внешний вызов без водителя — как до этапа", () => {
    expect(consumerProfileOf(externalScope("read-only"))).toMatchObject({ externalAccess: "read-only", confirm: "client" })
    expect(consumerProfileOf({ projectDir: PROJECT })).toMatchObject({ kind: "external", confirm: "client", contextEconomy: true, autoSince: true })
    expect(consumerProfileOf({ projectDir: PROJECT }).externalAccess).toBeUndefined()
  })
})

describe("конвейер на профилях токена", () => {
  let hub: FakeHub
  beforeEach(() => { hub = fakeHubPort() })

  it("trusted: наблюдение отдаётся целиком — dedup не вызывается, скриншот без сравнения с прошлым кадром", async () => {
    await run(hub, externalScope("trusted"), "fs__take_snapshot", {})
    await run(hub, externalScope("trusted"), "fs__take_screenshot", {})
    expect(hub.dedupCalls).toBe(0)
    expect(hub.screenshotDiff).toEqual([false])
  })

  it("guarded с economy: dedup и сравнение кадров работают как до этапа", async () => {
    await run(hub, externalScope("guarded", true), "fs__take_snapshot", {})
    await run(hub, externalScope("guarded", true), "fs__take_screenshot", {})
    expect(hub.dedupCalls).toBe(1)
    expect(hub.screenshotDiff).toEqual([true])
  })

  it("капы и указатель дочитки действуют при любом профиле", async () => {
    hub.replies.set("read_text_file", "x".repeat(500))
    const result = await run(hub, externalScope("trusted"), "fs__read_text_file", { path: `${PROJECT}/a.ts` })
    expect(textOf(result)).toContain('recall {id:"r-1"')
  })

  it("read-only: чтения проходят, запись, консоль и неизвестные инструменты — отказ до исполнения", async () => {
    await run(hub, externalScope("read-only"), "fs__read_text_file", { path: `${PROJECT}/a.ts` })
    await run(hub, externalScope("read-only"), "recall", { id: "r-1" })
    expect(await denial(run(hub, externalScope("read-only"), "fs__write_file", { path: `${PROJECT}/a.ts`, content: "x" }))).toBe(readOnlyDenyMessage("fs__write_file"))
    expect(await denial(run(hub, externalScope("read-only"), "run_command", { command: "ls" }))).toContain("только для чтения")
    expect(await denial(run(hub, externalScope("read-only"), "fs__frobnicate", {}))).toContain("только для чтения")
    expect(hub.calls.map(c => c.name)).toEqual(["read_text_file"])
    expect(hub.native.map(n => n.name)).toEqual(["recall"])
  })

  it("read-only: классификация — ось access = plan", () => {
    expect(readOnlyToolVisible("fs__read_text_file")).toBe(true)
    expect(readOnlyToolVisible("search_tools")).toBe(true)
    expect(readOnlyToolVisible("fs__write_file")).toBe(false)
    expect(readOnlyCallAllowed("call_tool", { name: "fs__write_file", arguments: {} })).toBe(true) // обёртка: цель проверяется после resolve
    expect(readOnlyCallAllowed("fs__edit_file", {})).toBe(false)
  })

  for (const access of ["trusted", "guarded", "read-only"] as const) {
    it(`${access}: жёсткий запрет и правило deny действуют при любом профиле`, async () => {
      const rules: PermissionRules = { deny: ["fs__read_text_file(*.env)"], allow: ["fs__read_text_file"] }
      expect(await denial(run(hub, externalScope(access, false, rules), "fs__read_text_file", { path: ".env" }))).toContain("fs__read_text_file(*.env)")
      expect(await denial(run(hub, externalScope(access, false, { allow: ["fs__write_file"] }), "fs__write_file", { path: ".git/config", content: "x" }, async () => ({ kind: "approve" })))).toContain("Жёсткий запрет")
      expect(await denial(run(hub, externalScope(access), "run_command", { command: "cd /tmp && rm -rf /" }, async () => ({ kind: "approve" })))).toContain("корень диска")
      expect(hub.calls).toEqual([])
    })
  }

  it("trusted: правило ask не спрашивает хаб — клиент подтверждает сам", async () => {
    let asked = 0
    await run(hub, externalScope("trusted", false, { ask: ["fs__write_file"] }), "fs__write_file", { path: `${PROJECT}/a.ts`, content: "x" }, async () => { asked++; return { kind: "approve" } })
    expect(asked).toBe(0)
    expect(hub.calls.map(c => c.name)).toEqual(["write_file"])
  })

  it("guarded: ask без водителя — dontAsk; одобрение — исполнение; отказ — подсказка; MRTR — готовый ответ без вызова сервера", async () => {
    const scope = externalScope("guarded", false, { ask: ["fs__write_file"] })
    const args = { path: `${PROJECT}/a.ts`, content: "x" }
    expect(await denial(run(hub, scope, "fs__write_file", args))).toContain("dontAsk")
    const asks: ConfirmAsk[] = []
    await run(hub, scope, "fs__write_file", args, async ask => { asks.push(ask); return { kind: "approve" } })
    expect(asks).toEqual([{ name: "fs__write_file", args, rule: "fs__write_file" }])
    expect(await denial(run(hub, scope, "fs__write_file", args, async () => ({ kind: "deny", message: "нет" })))).toBe("нет")
    const interim = { resultType: "input_required", content: [] }
    expect(await run(hub, scope, "fs__write_file", args, async () => ({ kind: "result", result: interim }))).toBe(interim)
    expect(hub.calls.map(c => c.name)).toEqual(["write_file"])
  })
})
