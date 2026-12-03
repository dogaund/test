/** Shared by API bundles; keeps ordinary requests out of a state replacement. */
const state = globalThis as typeof globalThis & { __hubBackupBusy?: boolean }

export function backupBusy(): boolean { return state.__hubBackupBusy === true }
export function beginBackup(): () => void {
  if (backupBusy()) throw new Error("Уже выполняется экспорт или восстановление")
  state.__hubBackupBusy = true
  return () => { state.__hubBackupBusy = false }
}
