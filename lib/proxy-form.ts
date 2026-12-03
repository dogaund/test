export interface ProxyRow { route: string; address: string; username: string; password: string }
const decode = (text: string) => { try { return decodeURIComponent(text) } catch { return text } }
export function decodeProxyRows(value: string): ProxyRow[] {
  return (value.trim() ? value.split(";").filter(Boolean) : [""]).map(part => {
    const routeMatch = /^(http|https|socks)=/i.exec(part.trim())
    const route = routeMatch?.[1].toLowerCase() ?? ""
    const address = part.trim().slice(routeMatch?.[0].length ?? 0)
    const match = /^([a-z][a-z0-9+.-]*:\/\/)?([^/@]*)@(.+)$/i.exec(address)
    if (!match) return { route, address, username: "", password: "" }
    const colon = match[2].indexOf(":")
    return { route, address: (match[1] ?? "") + match[3], username: decode(colon < 0 ? match[2] : match[2].slice(0, colon)), password: colon < 0 ? "" : decode(match[2].slice(colon + 1)) }
  })
}
export function encodeProxyRows(rows: ProxyRow[]): string {
  return rows.filter(row => row.address.trim()).map(row => {
    let address = row.address.trim()
    if (/@/.test(address)) throw Error("Введите логин и пароль в отдельных полях авторизации")
    if (row.username || row.password) {
      const scheme = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(address)?.[0] ?? ""
      address = (scheme || "http://") + encodeURIComponent(row.username) + ":" + encodeURIComponent(row.password) + "@" + address.slice(scheme.length)
    }
    return (row.route ? row.route + "=" : "") + address
  }).join(";")
}
