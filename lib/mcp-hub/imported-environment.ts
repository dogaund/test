import fs from "node:fs"
import path from "node:path"
import { getHubHome } from "./cache-dir"

export const IMPORTED_ENV_FILE = "imported-environment.json"
const DENIED = /^(?:NODE_|NEXT_|MCP_HUB_(?:HOME|CACHE_DIR|PROVIDERS_CONFIG)$|PATH$|HOME$|USERPROFILE$|PORT$|V0_|TRANSFORMERS_CACHE$)/i
export function portableEnvName(name: string): boolean {
  return /^[A-Z_][A-Z0-9_]{0,127}$/i.test(name) && !DENIED.test(name)
}

const runtime = globalThis as typeof globalThis & {
  __hubImportedEnv?: { signature: string; originals: Map<string, string | undefined> }
}

export function loadImportedEnvironment(): void {
  const file = path.join(getHubHome(), IMPORTED_ENV_FILE)
  let signature = file + ":missing"
  try { const stat = fs.statSync(file); signature = `${file}:${stat.mtimeMs}:${stat.size}` } catch { /* no imported environment */ }
  if (runtime.__hubImportedEnv?.signature === signature) return
  for (const [name, original] of runtime.__hubImportedEnv?.originals ?? []) {
    if (original === undefined) delete process.env[name]
    else process.env[name] = original
  }
  const originals = new Map<string, string | undefined>()
  let values: Record<string, unknown> = {}
  try { values = JSON.parse(fs.readFileSync(file, "utf8")) } catch { /* optional */ }
  for (const [name, value] of Object.entries(values ?? {})) {
    if (!portableEnvName(name) || typeof value !== "string" || value.length > 1_048_576) continue
    originals.set(name, process.env[name])
    process.env[name] = value
  }
  runtime.__hubImportedEnv = { signature, originals }
}
