import { cleanBackupBrowser, isBackupUiKey, type BackupBrowserState } from "@/lib/mcp-hub/backup-types"

export function captureBackupBrowser(): BackupBrowserState {
  const result: BackupBrowserState = { local: {}, session: {} }
  for (const scope of ["local", "session"] as const) {
    try {
      const storage = scope === "local" ? localStorage : sessionStorage
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index)
        if (key && isBackupUiKey(key)) result[scope][key] = storage.getItem(key) ?? ""
      }
    } catch { /* browser storage may be unavailable; server data is still exported */ }
  }
  return cleanBackupBrowser(result)
}

export function restoreBackupBrowser(value: unknown): void {
  const next = cleanBackupBrowser(value), previous = captureBackupBrowser()
  function apply(state: BackupBrowserState) {
    for (const scope of ["local", "session"] as const) {
      const storage = scope === "local" ? localStorage : sessionStorage
      const remove: string[] = []
      for (let index = 0; index < storage.length; index++) { const key = storage.key(index); if (key && isBackupUiKey(key)) remove.push(key) }
      remove.forEach((key) => storage.removeItem(key))
      Object.entries(state[scope]).forEach(([key, item]) => storage.setItem(key, item))
    }
  }
  try { apply(next) } catch (error) { apply(previous); throw error }
}
