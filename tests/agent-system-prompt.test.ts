import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readSettings, writeAgentSystemPrompt } from "@/lib/mcp-hub/config"
import { createChat, createProject, updateProject } from "@/lib/mcp-hub/agent/store"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"
import { DEFAULT_AGENT_SYSTEM_PROMPT, effectiveAgentSystemPrompt, renderAgentSystemPrompt, validateAgentSystemPrompt } from "@/lib/mcp-hub/agent/system-prompt"
import { createTestSessionService } from "./helpers/session-harness"

const before = process.env.MCP_HUB_HOME
const homes: string[] = []
afterEach(() => {
  if (before === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = before
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true })
})

function isolatedHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-system-prompt-"))
  homes.push(home)
  process.env.MCP_HUB_HOME = home
  return home
}

describe("системный промпт Coding Agent", () => {
  it("встроенный текст остаётся текущим и подставляет папку проекта", () => {
    expect(DEFAULT_AGENT_SYSTEM_PROMPT).toContain("НИКОГДА не утверждай")
    expect(renderAgentSystemPrompt(DEFAULT_AGENT_SYSTEM_PROMPT, "/example")).toContain("Папка проекта: /example. Все файловые операции — внутри неё.")
    expect(renderAgentSystemPrompt("Свой текст", "/example")).toBe("Свой текст\nПапка проекта: /example. Все файловые операции — внутри неё.")
  })

  it("общая настройка сохраняется и сбрасывается к встроенному тексту", () => {
    isolatedHome()
    expect(effectiveAgentSystemPrompt(readSettings().agentSystemPrompt)).toBe(DEFAULT_AGENT_SYSTEM_PROMPT)
    writeAgentSystemPrompt(validateAgentSystemPrompt(" Общий промпт "))
    expect(readSettings().agentSystemPrompt).toBe("Общий промпт")
    writeAgentSystemPrompt(null)
    expect(effectiveAgentSystemPrompt(readSettings().agentSystemPrompt)).toBe(DEFAULT_AGENT_SYSTEM_PROMPT)
    expect(() => validateAgentSystemPrompt("  ")).toThrow()
  })

  it("проект наследует текущий общий промпт после сброса", () => {
    const home = isolatedHome()
    const project = createProject({ name: "Проект", dir: home, dirWasPreexisting: false })
    writeAgentSystemPrompt("Общий")
    expect(effectiveAgentSystemPrompt(readSettings().agentSystemPrompt, project.settings.systemPromptOverride)).toBe("Общий")
    const local = updateProject(project.id, { settings: { systemPromptOverride: "Особый" } })
    expect(effectiveAgentSystemPrompt(readSettings().agentSystemPrompt, local.settings.systemPromptOverride)).toBe("Особый")
    const reset = updateProject(project.id, { settings: { systemPromptOverride: null } })
    writeAgentSystemPrompt("Общий новый")
    expect(effectiveAgentSystemPrompt(readSettings().agentSystemPrompt, reset.settings.systemPromptOverride)).toBe("Общий новый")
    expect(() => updateProject(project.id, { settings: { systemPromptOverride: "" } })).toThrow()
  })

  it("состав запроса использует проектный текст, а после сброса — общий", () => {
    const home = isolatedHome()
    const project = createProject({ name: "Проект", dir: home, dirWasPreexisting: false })
    const chat = createChat(project.id)
    const service = createTestSessionService({ host: {} as DelegateHost, listTools: () => [], acquire: () => null })
    writeAgentSystemPrompt("Общая инструкция")
    const inherited = service.prepareRequest(chat.id, "вопрос", []).messages[0].content
    expect(inherited).toContain("Общая инструкция")
    expect(inherited).toContain(`Папка проекта: ${home}`)
    updateProject(project.id, { settings: { systemPromptOverride: "Локальная инструкция" } })
    expect(service.prepareRequest(chat.id, "вопрос", []).messages[0].content).toContain("Локальная инструкция")
    updateProject(project.id, { settings: { systemPromptOverride: null } })
    expect(service.prepareRequest(chat.id, "вопрос", []).messages[0].content).toContain("Общая инструкция")
  })
})
