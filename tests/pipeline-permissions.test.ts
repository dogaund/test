/**
 * ARCH7 §2.6 (этап 7.2): правила доступа deny → ask → allow, синтаксис
 * tool(шаблон), составные команды bash, запрет голым именем в схемах и
 * неотключаемый жёсткий запрет.
 */
import { describe, expect, it } from "vitest"
import {
  bareDeniedTools, evaluatePermission, evaluatePermissionAll, hardDenyReason, parseRule, schemaDeniedByRules,
  splitShellCommand, validatePermissionRules, type PermissionRules,
} from "@/lib/mcp-hub/pipeline/permissions"
import { ToolCatalog, type ToolVisibilityContext } from "@/lib/mcp-hub/agent/core/tool-catalog"
import { testAccess } from "./helpers/builders"
import type { ToolDef } from "@/lib/mcp-hub/protocol"
import { collectUntilDone, createTestStand } from "./helpers/session-harness"
import { fakeHost, mkLease, okResult, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"

const ctx = { projectDir: "/work/proj", home: "/home/u" }
const bash = (command: string) => ({ name: "run_command", arguments: { command } })
const write = (p: string) => ({ name: "fs__write_file", arguments: { path: p, content: "x" } })

describe("правила доступа: синтаксис", () => {
  it("tool и tool(шаблон); пустой шаблон и мусор — ошибка с понятным текстом", () => {
    expect(parseRule("fs__write_file")).toMatchObject({ tool: "fs__write_file", pattern: null })
    expect(parseRule("bash(git push *)")).toMatchObject({ tool: "bash", pattern: "git push *" })
    expect(() => parseRule("bash()")).toThrow(/пустой шаблон/)
    expect(() => parseRule("bad name(x")).toThrow(/tool или tool\(шаблон\)/)
  })

  it("validatePermissionRules: только deny/ask/allow, массивы строк", () => {
    expect(validatePermissionRules({ deny: [" fs__* "], ask: [] })).toEqual({ deny: ["fs__*"], ask: [] })
    expect(validatePermissionRules(null)).toBeUndefined()
    expect(() => validatePermissionRules({ block: [] })).toThrow(/неизвестный раздел/)
    expect(() => validatePermissionRules({ deny: "fs__x" })).toThrow(/массив строк/)
  })
})

describe("правила доступа: порядок deny → ask → allow", () => {
  const rules: PermissionRules = { deny: ["bash(rm *)"], ask: ["bash(git push *)"], allow: ["bash(git *)", "bash(npm test)"] }

  it("запрет монотонен: более узкое разрешение его не снимает", () => {
    expect(evaluatePermission({ deny: ["fs__write_file"], allow: ["fs__write_file(src/**)"] }, write("src/a.ts"), ctx)).toEqual({ kind: "deny", rule: "fs__write_file" })
  })

  it("составная команда проверяется по каждой подкоманде (&&, ;, |, $(…), `…`)", () => {
    expect(splitShellCommand("git add . && git commit -m 'a; b' | tee log; echo $(rm -rf x) `ls`")).toEqual(["git add .", "git commit -m 'a; b'", "tee log", "echo $(rm -rf x) `ls`", "rm -rf x", "ls"])
    expect(evaluatePermission(rules, bash("git status && rm build.log"), ctx)?.kind).toBe("deny")
    expect(evaluatePermission(rules, bash("echo $(rm -rf x)"), ctx)?.kind).toBe("deny")
    expect(evaluatePermission(rules, bash("git fetch && git push origin main"), ctx)?.kind).toBe("ask")
  })

  it("«git push *» совпадает и с самим git push; allow — только если покрыты ВСЕ подкоманды", () => {
    expect(evaluatePermission(rules, bash("git push"), ctx)?.kind).toBe("ask")
    expect(evaluatePermission(rules, bash("git status && npm test"), ctx)?.kind).toBe("allow")
    expect(evaluatePermission(rules, bash("git status && make"), ctx)).toBeNull()
  })

  it("неразбираемая команда при консольных правилах требует подтверждения", () => {
    expect(splitShellCommand("echo 'unterminated")).toBeNull()
    expect(evaluatePermission(rules, bash("echo 'unterminated"), ctx)).toMatchObject({ kind: "ask" })
    // Без консольных правил — решения нет (поведение не меняется).
    expect(evaluatePermission({ deny: ["fs__write_file"] }, bash("echo 'unterminated"), ctx)).toBeNull()
  })

  it("файловые шаблоны: имя файла, путь от проекта, * не пересекает /, ** — пересекает", () => {
    const files: PermissionRules = { deny: ["fs__write_file(.env)", "fs__write_file(secrets/*)"], ask: ["fs__write_file(src/**)"] }
    expect(evaluatePermission(files, write("/work/proj/deep/.env"), ctx)?.kind).toBe("deny")
    expect(evaluatePermission(files, write("secrets/key.pem"), ctx)?.kind).toBe("deny")
    expect(evaluatePermission(files, write("secrets/sub/key.pem"), ctx)).toBeNull()
    expect(evaluatePermission(files, write("src/a/b.ts"), ctx)?.kind).toBe("ask")
  })

  it("обёртки: решение по всем внутренним вызовам (deny > ask > allow)", () => {
    expect(evaluatePermissionAll(rules, [bash("git status"), bash("rm x")], ctx)?.kind).toBe("deny")
    expect(evaluatePermissionAll(rules, [bash("git status"), bash("make")], ctx)).toBeNull()
  })
})

describe("запрет голым именем: инструмент не попадает в схемы", () => {
  it("ToolCatalog убирает схему и отказывает в рантайме; шаблонный запрет схему не трогает", () => {
    const rules: PermissionRules = { deny: ["fs__write_file", "bash(rm *)", "git__*"] }
    expect(bareDeniedTools(rules).map(r => r.raw)).toEqual(["fs__write_file", "git__*"])
    expect(schemaDeniedByRules(rules, "fs__write_file")).toBe(true)
    expect(schemaDeniedByRules(rules, "git__git_push")).toBe(true)
    expect(schemaDeniedByRules(rules, "run_command")).toBe(false)
    const visibility: ToolVisibilityContext = {
      poolMode: "worker", access: testAccess(), hasUnresolvedRecovery: false, workerScoutAvailable: false,
      allowedServers: [], codeIndexEnabled: true, requestExclusions: new Set<string>(), permissions: rules,
    }
    const def = (name: string) => ({ name, description: name, inputSchema: { type: "object" } })
    const catalog = new ToolCatalog()
    const names = catalog.buildSchemasForTurn([def("fs__write_file"), def("fs__read_file"), def("run_command"), def("git__git_status")], visibility).map(t => t.name)
    expect(names).toEqual(["fs__read_file", "run_command"])
    expect(catalog.checkAccess("fs__write_file", visibility)).toMatchObject({ allowed: false })
  })
})

describe("жёсткий запрет (не настраивается)", () => {
  it("корень диска, домашний каталог, .git — для записи и rm", () => {
    expect(hardDenyReason(bash("rm -rf /"), ctx)).toContain("корень диска")
    expect(hardDenyReason(bash("sudo rm -rf ~"), ctx)).toContain("домашний каталог")
    expect(hardDenyReason(bash("rm -rf $HOME/"), ctx)).toContain("домашний каталог")
    expect(hardDenyReason(bash("rm -rf .git"), ctx)).toContain(".git")
    expect(hardDenyReason(write(".git/hooks/pre-commit"), ctx)).toContain(".git")
    expect(hardDenyReason(write(".gitignore"), ctx)).toBeNull()
  })

  it("рекурсивное удаление за пределами проекта; внутри проекта и без -r — не запрет", () => {
    expect(hardDenyReason(bash("rm -rf /tmp/other"), ctx)).toContain("за пределами проекта")
    expect(hardDenyReason(bash("rm -rf build dist"), ctx)).toBeNull()
    expect(hardDenyReason(bash("rm -f /tmp/one.log"), ctx)).toBeNull()
    expect(hardDenyReason({ name: "run_command", arguments: { command: "rm -rf build", cwd: "../elsewhere" } }, ctx)).toContain("за пределами проекта")
  })

  it("разметка и затирание устройств", () => {
    expect(hardDenyReason(bash("mkfs.ext4 /dev/sda1"), ctx)).toContain("разметка")
    expect(hardDenyReason(bash("dd if=/dev/zero of=/dev/sda bs=1M"), ctx)).toContain("устройство")
    expect(hardDenyReason(bash("dd if=a.img of=b.img"), ctx)).toBeNull()
  })
})

describe("водитель чата: правила проекта и жёсткий запрет до исполнения (ARCH7 §2.6)", () => {
  const WRITE: ToolDef = { name: "fs__write_file", description: "пишет файл", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } }
  const RUN: ToolDef = { name: "run_command", description: "консоль", inputSchema: { type: "object", properties: { command: { type: "string" } } } }

  async function turn(permissions: PermissionRules | undefined, calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) {
    const { chat } = createTestChat({ prefix: "arch7-perm-", settings: { confirmMode: "auto", ...(permissions ? { permissions } : {}) }, userText: "сделай" })
    const client = scriptedClient([{ toolCalls: calls }, { text: "готово" }])
    const host = fakeHost({ [WRITE.name]: okResult("записано"), [RUN.name]: okResult("выполнено") })
    const { svc } = createTestStand({ client, host, listTools: () => [WRITE, RUN], leaseEach: mkLease })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    const toolText = (id: string) => String(client.calls[1]?.find(m => m.role === "tool" && m.toolCallId === id)?.content ?? "")
    return { host, toolText }
  }

  it("deny по шаблону: вызов не исполняется, модель получает текст правила", async () => {
    const { host, toolText } = await turn({ deny: ["fs__write_file(*.env)"] }, [{ id: "w1", name: WRITE.name, arguments: { path: ".env", content: "x" } }, { id: "w2", name: WRITE.name, arguments: { path: "a.ts", content: "x" } }])
    expect(toolText("w1")).toContain("Запрещено правилом проекта «fs__write_file(*.env)»")
    expect(host.ranArgs.map(a => a.path)).toEqual(["a.ts"])
  })

  it("deny голым именем: инструмента нет в схемах хода", () => {
    const stand = createTestStand({ client: scriptedClient([{ text: "—" }]), host: fakeHost(), listTools: () => [WRITE, RUN], leaseEach: mkLease })
    const { chat } = createTestChat({ prefix: "arch7-perm-schema-", settings: { confirmMode: "auto", permissions: { deny: ["run_command"] } } })
    const prepared = stand.svc.prepareRequest(chat.id, "x", [])
    expect(prepared.tools.map(t => t.name)).not.toContain("run_command")
    expect(prepared.tools.map(t => t.name)).toContain("fs__write_file")
  })

  it("жёсткий запрет: rm -rf за пределами проекта не доходит до хоста (без правил проекта)", async () => {
    const { host, toolText } = await turn(undefined, [{ id: "r1", name: RUN.name, arguments: { command: "rm -rf /tmp/elsewhere" } }])
    expect(host.ran).not.toContain(RUN.name)
    expect(toolText("r1")).toContain("Жёсткий запрет хаба")
  })

  it("без правил поведение не меняется: удаление внутри проекта исполняется", async () => {
    const { host } = await turn(undefined, [{ id: "r2", name: RUN.name, arguments: { command: "rm -rf build" } }])
    expect(host.ran).toContain(RUN.name)
  })
})
