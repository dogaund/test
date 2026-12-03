/**
 * Short server aliases: the `<server>__<tool>` prefix is repeated in the
 * model's context on EVERY tools/list entry, every mention and every call.
 * `filesystem__read_file` → `fs__read_file` (−10 chars per mention),
 * `chrome-devtools__take_snapshot` → `cdt__take_snapshot` (−12).
 * On long sessions this adds up to a real saving at zero information cost —
 * the tool descriptions still carry all the searchable keywords.
 */

/** Curated aliases for well-known servers. */
const CURATED_ALIASES: Record<string, string> = {
  filesystem: "fs",
  "chrome-devtools": "cdt",
  playwright: "pw",
  "zenith-mcp": "zen",
  "codebase-memory-mcp": "cbm",
  context7: "c7",
  codemod: "cmod",
  serena: "srn",
  // git is already minimal
}

/**
 * Generates a short alias for an unknown server name:
 * hyphen/underscore-separated words → first letters ("my-cool-server" → "mcs"),
 * single word → first 3 characters. Falls back to the full name on collision.
 */
function generateAlias(name: string): string {
  const parts = name.split(/[-_.]+/).filter(Boolean)
  if (parts.length >= 2) return parts.map((p) => p[0]).join("").toLowerCase()
  return name.slice(0, 3).toLowerCase()
}

export interface AliasMaps {
  /** server name → alias actually used as the tool-name prefix */
  toAlias: Map<string, string>
  /** alias → server name (for resolving incoming calls) */
  toServer: Map<string, string>
}

/**
 * Builds collision-free alias maps for the given server names.
 * An alias is only used when it is shorter than the original name and unique;
 * otherwise the full server name stays as the prefix.
 */
export function buildAliasMaps(serverNames: string[]): AliasMaps {
  const toAlias = new Map<string, string>()
  const toServer = new Map<string, string>()
  // Reserve full names first so an alias can never shadow another real server
  const taken = new Set(serverNames)

  for (const name of serverNames) {
    const candidate = CURATED_ALIASES[name] ?? generateAlias(name)
    const useful = candidate.length < name.length && candidate.length > 0
    const free = !taken.has(candidate) || candidate === name
    const alias = useful && free ? candidate : name
    taken.add(alias)
    toAlias.set(name, alias)
    if (alias !== name) toServer.set(alias, name)
  }
  return { toAlias, toServer }
}
