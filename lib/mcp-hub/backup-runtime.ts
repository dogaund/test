import fs from "node:fs/promises"
import path from "node:path"
import { beginBackup } from "./backup-lock"
import { getHubManager, disposeHubForRestore } from "./hub"
import { agentSession } from "./agent/wiring"
import { resetAgentSessionAfterRestore } from "./agent/session"
import { getDelegatePersistence } from "./delegate/persistence"
import { flushCacheWrites } from "./cache-store"
import { getHubHome } from "./cache-dir"
import { reloadRegistryAfterRestore } from "./delegate/models-registry"
import { chatGptAuthBusy, resetChatGptAuthAfterRestore } from "./delegate/chatgpt-auth"
import { getTunnelManager } from "./tunnel"
import { createStateBackup, restoreStateBackup, type ExportOptions } from "./state-backup"

async function prepare() {
  const manager = getHubManager(true)
  if (agentSession().hasActiveRuns()) throw new Error("Завершите или остановите ходы Coding Agent перед копированием или импортом")
  if (chatGptAuthBusy()) throw new Error("Идёт обновление авторизации ChatGPT. Повторите операцию после завершения")
  manager.assertBackupIdle()
  await manager.getDelegateService().prepareStateBackup()
  flushCacheWrites()
  return manager
}

export async function exportApplicationState(options: ExportOptions) {
  const release = beginBackup()
  try {
    const manager = await prepare()
    return await createStateBackup(options, {
      runtime: manager.exportBackupRuntime(),
      snapshotDatabase: (file) => getDelegatePersistence().exportSnapshotTo(file),
    })
  } finally { release() }
}

export async function importApplicationState(token: string) {
  const release = beginBackup()
  try {
    const manager = await prepare()
    const previousRuntime = manager.exportBackupRuntime()
    async function reload() {
      // A partly constructed replacement must not survive a failed restore.
      await disposeHubForRestore()
      getDelegatePersistence().close()
      reloadRegistryAfterRestore()
      resetAgentSessionAfterRestore()
      resetChatGptAuthAfterRestore()
      getHubManager(true)
    }
    return await restoreStateBackup(token, {
      beforeCommit: async () => {
        getTunnelManager().stop()
        await disposeHubForRestore()
        getDelegatePersistence().close()
      },
      reload,
      stopFailedRuntime: async () => {
        await disposeHubForRestore()
        getDelegatePersistence().close()
      },
      rollbackRuntime: async () => {
        await fs.mkdir(getHubHome(), { recursive: true })
        await fs.writeFile(path.join(getHubHome(), "backup-runtime.json"), JSON.stringify(previousRuntime), { mode: 0o600 })
        await reload()
      },
    })
  } finally { release() }
}
