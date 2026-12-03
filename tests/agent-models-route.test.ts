import { beforeEach, describe, expect, it, vi } from "vitest"
import os from "node:os"
import { createProject, updateProject } from "@/lib/mcp-hub/agent/store"
import { GET } from "@/app/api/agent/models/route"

const mocks = vi.hoisted(() => ({ list: vi.fn(), poolError: vi.fn() }))
vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), guardDashboardRequest: async () => null }))
vi.mock("@/lib/mcp-hub/hub", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/hub")>()), getHubManager: () => ({ getDelegateService: () => ({
  listAgentModels: mocks.list, agentPoolDisabledMessage: mocks.poolError,
}) }) }))

beforeEach(() => {
  mocks.list.mockReset().mockReturnValue([])
  mocks.poolError.mockReset().mockReturnValue(null)
})

describe("model catalogue API uses the project's mode", () => {
  it.each([ ["worker", "worker"], ["router", "router"], ["supervisor", "worker"] ] as const)(
    "%s uses the %s pool", async (mode, role) => {
      const project = createProject({ name: mode, dir: os.tmpdir(), dirWasPreexisting: true })
      updateProject(project.id, { settings: { poolMode: mode } })
      const response = await GET(new Request(`http://localhost/api/agent/models?projectId=${project.id}`))
      expect(response.status).toBe(200)
      expect((await response.json()).role).toBe(role)
      expect(mocks.list).toHaveBeenCalledWith(role)
    },
  )

  it("explains an empty list when the mode's pool is switched off", async () => {
    const project = createProject({ name: "off", dir: os.tmpdir(), dirWasPreexisting: true })
    mocks.poolError.mockReturnValue("Пул выключен")
    const response = await GET(new Request(`http://localhost/api/agent/models?projectId=${project.id}`))
    expect(await response.json()).toMatchObject({ models: [], poolError: "Пул выключен" })
  })
})
