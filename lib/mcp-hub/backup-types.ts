export interface BackupBrowserState {
  local: Record<string, string>
  session: Record<string, string>
}
export interface BackupManifest {
  format: "mcp-hub-backup"
  version: 1
  createdAt: string
  projectFiles: boolean
  semanticModel?: boolean
  projects: Array<{ id: string; name: string; dir: string; root?: string; relative?: string }>
  projectRoots: Array<{ id: string; source: string }>
  locations?: { home: string; cache: string; providers: string; app: string }
  browser: BackupBrowserState
  files: number
  bytes: number
  chats: number
  providers: number
  models: number
  warnings: string[]
}

export function isBackupUiKey(key: string): boolean {
  return key.startsWith("agent-") || key.startsWith("mcp-hub:")
}

export function cleanBackupBrowser(value: unknown): BackupBrowserState {
  const result: BackupBrowserState = { local: {}, session: {} }
  if (!value || typeof value !== "object") return result
  for (const scope of ["local", "session"] as const) {
    const items = (value as Record<string, unknown>)[scope]
    if (!items || typeof items !== "object" || Array.isArray(items)) continue
    for (const [key, entry] of Object.entries(items)) {
      if (isBackupUiKey(key) && key.length <= 256 && typeof entry === "string" && entry.length <= 100_000) result[scope][key] = entry
    }
  }
  return result
}
