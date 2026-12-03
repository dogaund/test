import { lookup } from "node:dns/promises"
import { BlockList, isIP } from "node:net"
import type { LookupAddress } from "node:dns"
import { findDisallowedOrigin } from "../path-guard"

const blocked = new BlockList()
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) blocked.addSubnet(address, prefix, "ipv4")
for (const [address, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10],
  ["ff00::", 8],
] as const) blocked.addSubnet(address, prefix, "ipv6")

export class BrowseTargetError extends Error {}

/** Only an exact host + port entry opts in to private network access. */
function explicitlyAllowedPrivate(url: URL, entries: string[]): boolean {
  const origin = url.origin.toLowerCase()
  const host = url.host.toLowerCase()
  return entries.some((entry) => {
    const rule = entry.trim().toLowerCase().replace(/\/$/, "")
    return rule === origin || (url.port !== "" && rule === host)
  })
}

export async function validateBrowseTarget(
  raw: string,
  config: { allowedOrigins?: string[]; originsEnforced?: boolean },
): Promise<{ url: URL; address: LookupAddress }> {
  let url: URL
  try { url = new URL(raw) } catch { throw new BrowseTargetError("некорректный URL") }
  if (!(["http:", "https:"].includes(url.protocol)) || url.username || url.password || !url.hostname) {
    throw new BrowseTargetError("допустимы только http(s) без учётных данных")
  }
  if (findDisallowedOrigin(raw, config.allowedOrigins ?? [], config.originsEnforced !== false)) {
    throw new BrowseTargetError("сайт не входит в список разрешённых origin")
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "")
  let addresses: LookupAddress[]
  try {
    addresses = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : await lookup(hostname, { all: true })
  } catch { throw new BrowseTargetError("не удалось разрешить адрес сайта") }
  if (!addresses.length) throw new BrowseTargetError("у сайта нет IP-адреса")
  if (addresses.some(({ address, family }) => blocked.check(address, family === 4 ? "ipv4" : "ipv6")) &&
      !explicitlyAllowedPrivate(url, config.allowedOrigins ?? [])) {
    throw new BrowseTargetError("доступ к локальной или частной сети требует точного origin с портом в allowedOrigins")
  }
  return { url, address: addresses[0] }
}
