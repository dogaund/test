/**
 * [session] ARCH6 §3.6: миграция цели v41 → v42 на границе хранения.
 *  - чат, записанный прежней версией (семь полей цели), читается как одна
 *    запись chat.goal; легаси-полей в прочитанном объекте нет;
 *  - перед ПЕРВОЙ записью исходный манифест сохраняется в `<файл>.v41.bak`;
 *  - после записи на диске только новый формат; повторное чтение идемпотентно.
 */
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { chatsDir, getChat, getChatMetadata, persistChatToDisk } from "@/lib/mcp-hub/agent/store"
import { createTestChat } from "./helpers/session-project"
import { legacyGoal } from "./helpers/goal"

describe("[session] миграция цели v41 → v42 при чтении чата", () => {
  it("легаси-манифест читается как запись chat.goal, бэкап — перед первой записью, затем только новый формат", () => {
    const { chat } = createTestChat({ prefix: "arch6-goal-mig-", userText: "сделай" })
    const file = path.join(chatsDir(), `${chat.id}.json`)
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
    // Формат ≤ v41: цель размазана по семи полям.
    Object.assign(manifest, {
      persistMode: true,
      goal: { goalId: "g1", kind: "code-change", sourceMessageAt: 1, projectId: chat.projectId },
      continuation: { status: "waiting", reason: "ждём", nextAt: 123, failures: 1, resumeAfterError: true },
      persistKicks: 3,
      lastCommittedClaim: "auto-continue:1",
    })
    fs.writeFileSync(file, JSON.stringify(manifest))

    const read = getChat(chat.id)!
    for (const key of ["continuation", "persistKicks", "persistSatisfied", "goalDecision", "persistUserResolution", "lastCommittedClaim"]) expect(key in read).toBe(false)
    expect(read.goal).toMatchObject({ v: 2, spec: { goalId: "g1" }, phase: { status: "waiting_retry", kicks: 3, failures: 1 }, lastClaim: "auto-continue:1" })
    expect(legacyGoal(read).continuation).toMatchObject({ status: "waiting", reason: "ждём", nextAt: 123 })
    expect(getChatMetadata(chat.id)?.goal?.phase.status).toBe("waiting_retry")

    expect(fs.existsSync(`${file}.v41.bak`)).toBe(false)
    persistChatToDisk(read)
    expect(JSON.parse(fs.readFileSync(`${file}.v41.bak`, "utf8")).persistKicks).toBe(3)
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"))
    expect(onDisk.continuation).toBeUndefined()
    expect(onDisk.persistKicks).toBeUndefined()
    expect(onDisk.goal.v).toBe(2)
    expect(getChat(chat.id)!.goal).toEqual(read.goal)
  })
})
