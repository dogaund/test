/**
 * Прокси встроенного браузера: маппинг адресов.
 *
 * Зачем прокси вообще: хаб пользователь смотрит через https-домен превью,
 * а прямой iframe на `http://localhost:3000` ломается дважды — mixed content
 * (https-страница не грузит http-фреймы) и «не тот localhost» (в браузере
 * пользователя это его машина, а не песочница с dev-сервером). Прокси живёт
 * на сервере хаба: оттуда localhost — правильный, отдаётся всё через origin
 * хаба, а заодно срезаются X-Frame-Options/CSP, запрещающие встраивание.
 *
 * Схема адреса: /api/agent/browse/{http|https}/{host}/{path}?{query}
 * Путь, а не query-параметр — чтобы ОТНОСИТЕЛЬНЫЕ ссылки страницы сами
 * резолвились под прокси. Контент страниц НЕ переписывается: корневые
 * ссылки (`/x`) промахиваются мимо префикса и возвращаются в прокси
 * 307-редиректом из proxy.ts по Referer (см. refererBrowseTarget) —
 * это единственный способ, не ломающий рантаймы фреймворков.
 *
 * Третья схема — файловая: /api/agent/browse/file/{абсолютный-путь}.
 * Ввод «/vercel/share/v0-project» в адресной строке открывает листинг
 * папки песочницы или содержимое файла, как file:// в обычном браузере.
 */

const PROXY_PREFIX = "/api/agent/browse"

/** Полный URL → путь прокси. null — не http(s) (about:, data: и прочее не проксируем). */
export function toProxyPath(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== "http:" && u.protocol !== "https:") return null
    return `${PROXY_PREFIX}/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}`
  } catch {
    return null
  }
}

/** Путь похож на Windows-путь с буквой диска («C:\…» или «C:/…»)? */
export function isWindowsPath(p: string): boolean {
  return /^[a-z]:[\\/]/i.test(p)
}

/** Файловый путь («/vercel/share/…» или «C:\Users\…») → путь прокси файловой схемы. */
export function toFileProxyPath(fsPath: string): string {
  // Windows-Node отдаёт из path.join обратные слэши — приводим к прямым:
  // структура прокси-адреса всегда со слэшами. В POSIX-именах файлов «\»
  // легален, но браузерный листинг — не то место, где эта экзотика важна.
  const normalized = fsPath.replace(/\\/g, "/")
  // Сегменты кодируются по одному: слэши структуры пути должны остаться.
  const encoded = normalized.split("/").map(encodeURIComponent).join("/")
  return `${PROXY_PREFIX}/file${encoded.startsWith("/") ? "" : "/"}${encoded}`
}

/**
 * Origin самого хаба — для браузерных инструментов (CDP/Playwright), которым
 * нужен ПОЛНЫЙ URL. 127.0.0.1, а не localhost: реальный Chrome может резолвить
 * localhost в ::1, где dev-сервер не слушает.
 */
export function hubOrigin(): string {
  return `http://127.0.0.1:${process.env.PORT || 3000}`
}

/**
 * Локальная цель навигации браузерного инструмента → полный URL через прокси
 * хаба. null — цель не локальная (обычный http(s), about: и т.п.), оставить
 * как есть.
 *
 * Закрывает разрыв между инструкцией агенту и реальностью CDP: промпт учит
 * «открой /api/agent/browse/file/<путь>», но настоящему браузеру нужен полный
 * URL, а file:// и голые пути упирались в guard'ы. Понимаем все формы, в
 * которых модели передают локальную цель:
 * - "/api/agent/browse/…"        — относительный путь прокси → приклеить origin;
 * - "file:///vercel/…/x.html"    — file-URL → файловая схема прокси;
 * - "/vercel/…/x.html", "C:\…"   — голый абсолютный путь → файловая схема.
 * Голый путь без слэша в начале не трогаем: это может быть что угодно.
 */
export function normalizeNavigateTarget(raw: string): string | null {
  const s = raw.trim()
  if (s.startsWith(`${PROXY_PREFIX}/`)) return `${hubOrigin()}${s}`
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s)
      const decoded = decodeURIComponent(u.pathname)
      // file:///C:/x → pathname "/C:/x": ведущий слэш Windows-пути лишний.
      const fsPath = isWindowsPath(decoded.slice(1)) ? decoded.slice(1) : decoded
      return `${hubOrigin()}${toFileProxyPath(fsPath)}`
    } catch {
      return null
    }
  }
  // Голый абсолютный путь ФС. "//host/share" (UNC) сюда не относится.
  if ((s.startsWith("/") && !s.startsWith("//")) || isWindowsPath(s)) {
    return `${hubOrigin()}${toFileProxyPath(s)}`
  }
  return null
}

/**
 * Копия аргументов для проверки guard'ами, где каждый URL прокси хаба заменён
 * своей ВЛОЖЕННОЙ целью: файловая схема → путь ФС (его проверит guard
 * директорий), http(s)-схема → исходный адрес (его проверит guard сайтов).
 * Без этого прокси был бы обходом обоих guard'ов: сам-то он живёт на
 * разрешённом origin хаба, а внутри может нести и /etc/passwd, и evil.com.
 * Исходные аргументы не мутируются — вниз уходит нормализованный вариант.
 */
export function unwrapBrowseUrlsForGuard(value: unknown): unknown {
  if (typeof value === "string") {
    if (!value.includes(`${PROXY_PREFIX}/`)) return value
    return fromProxyPath(value) ?? value
  }
  if (Array.isArray(value)) return value.map(unwrapBrowseUrlsForGuard)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = unwrapBrowseUrlsForGuard(v)
    return out
  }
  return value
}

/** Путь прокси (или полный URL с ним) → исходный адрес. null — не наш путь. */
export function fromProxyPath(pathOrHref: string): string | null {
  const idx = pathOrHref.indexOf(`${PROXY_PREFIX}/`)
  if (idx === -1) return null
  const rest = pathOrHref.slice(idx + PROXY_PREFIX.length + 1)
  // Файловая схема: остаток — сам абсолютный путь. Windows-пути («C:/…»)
  // живут без корневого слэша — приклеивать его нельзя, «/C:/…» невалиден.
  if (rest.startsWith("file/")) {
    try {
      const decoded = decodeURIComponent(rest.slice("file/".length).replace(/\/{2,}/g, "/"))
      return isWindowsPath(decoded) ? decoded : `/${decoded}`
    } catch {
      return null
    }
  }
  const m = /^(https?)\/([^/?#]+)(.*)$/.exec(rest)
  if (!m) return null
  return `${m[1]}://${m[2]}${m[3] || "/"}`
}

/**
 * Извлекает цель прокси («{scheme}/{host}») из Referer-а запроса.
 *
 * Основа универсальности встроенного браузера: контент страниц НЕ
 * переписывается вообще. Корневые ссылки (`/_next/x.js`, `/assets/x`,
 * fetch("/api/…")) со страницы под прокси «промахиваются» мимо префикса
 * и прилетают на сервер хаба как есть — но их Referer содержит адрес
 * прокси-страницы. proxy.ts (middleware) по нему понимает, какому хосту
 * запрос предназначался, и отвечает 307 на префиксованный адрес.
 *
 * Почему это лучше переписывания: 307 невидим для DOM — `script.src`
 * остаётся «/_next/x.js», каким его ждут рантаймы фреймворков (Turbopack
 * сверяет src чанков с зашитым base, React RSC вставляет URL чанков из
 * flight-payload буквально). Любая попытка переписать эти URL в контенте
 * ломает гидрацию; редирект — не ломает ничего и работает с любым стеком.
 */
export function refererBrowseTarget(referer: string | null): string | null {
  if (!referer) return null
  const m = new RegExp(`${escapeRe(PROXY_PREFIX)}/(https?/[^/?#]+)`).exec(referer)
  if (!m) return null
  const [scheme, host] = m[1].split("/")
  return isValidHost(host) ? `${scheme}/${host}` : null
}

/**
 * Cookie с последней целью прокси — запасной канал для refererBrowseTarget.
 * Referer хрупок: приватные режимы, расширения и промежуточные прокси
 * (включая инфраструктуру превью) его режут — тогда «промахнувшиеся»
 * запросы страницы не возвращаются в прокси, и страница молча остаётся
 * без чанков (не гидрируется) и без внедрённых стилей. Cookie ставится
 * route-handler'ом прокси при выдаче HTML и живёт на origin хаба, поэтому
 * доезжает всегда. Значение — «{scheme}/{host}» в encodeURIComponent.
 */
export const BROWSE_TARGET_COOKIE = "__mcpHubBrowseTarget"

/** Достаёт цель прокси из заголовка Cookie. null — нет или невалидна. */
export function cookieBrowseTarget(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null
  const m = new RegExp(`(?:^|;\\s*)${BROWSE_TARGET_COOKIE}=([^;]+)`).exec(cookieHeader)
  if (!m) return null
  try {
    const value = decodeURIComponent(m[1])
    const [scheme, host] = value.split("/")
    return (scheme === "http" || scheme === "https") && host && isValidHost(host) ? `${scheme}/${host}` : null
  } catch {
    return null
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Маркер сообщений консоли iframe → панель (postMessage). */
export const CONSOLE_MARKER = "__mcpHubBrowserConsole"

/**
 * Скрипт-перехватчик консоли, внедряемый прокси в HTML-страницы: оборачивает
 * console.*, ловит window.onerror и unhandledrejection и шлёт записи родителю
 * через postMessage. Iframe сам по себе консоль наружу не отдаёт — devtools
 * пользователя показывает её, но панель хаба к devtools доступа не имеет.
 * ES5-синтаксис сознательно: страница может быть старой, а скрипт должен
 * выполниться до её собственных скриптов (внедряется первым в <head>).
 */
export const CONSOLE_CAPTURE_SCRIPT = `<script>(function(){
if(window.${CONSOLE_MARKER})return;window.${CONSOLE_MARKER}=1;
var F=function(a){try{if(typeof a==="string")return a;if(a instanceof Error)return a.stack||String(a);return JSON.stringify(a)}catch(e){return String(a)}};
var S=function(level,args){try{parent.postMessage({${CONSOLE_MARKER}:1,level:level,text:[].map.call(args,F).join(" ").slice(0,4000),at:Date.now()},"*")}catch(e){}};
["log","info","warn","error","debug"].forEach(function(m){var o=console[m];console[m]=function(){S(m,arguments);o&&o.apply(console,arguments)}});
window.addEventListener("error",function(e){S("error",[e.message+(e.filename?" ("+e.filename+":"+e.lineno+")":"")])});
window.addEventListener("unhandledrejection",function(e){var r=e.reason;S("error",["unhandledrejection: "+(r&&(r.stack||r.message)||String(r))])});
})()</script>`

/**
 * Внедряет перехватчик консоли в начало HTML-документа — сразу после <head>,
 * чтобы обёртки console.* встали ДО скриптов страницы (иначе ранние логи
 * улетят мимо). Фрагменты без <head>/<html> получают вставку префиксом.
 *
 * Стили страниц НЕ трогаем — в том числе скроллбары. Принудительная
 * стилизация уже пробовалась и была снята: тёмный трек уместен только на
 * тёмных сайтах, у корневого скроллбара трек рисуется поверх канваса
 * браузера (а не фона страницы) и от прозрачных цветов становится белой
 * полосой, а !important-правила ломали фирменные скроллбары чужих страниц.
 * Встроенный браузер показывает страницы как обычный браузер.
 */
export function injectConsoleCapture(html: string): string {
  const injected = CONSOLE_CAPTURE_SCRIPT
  const headMatch = /<head[^>]*>/i.exec(html)
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length
    return html.slice(0, at) + injected + html.slice(at)
  }
  const htmlMatch = /<html[^>]*>/i.exec(html)
  if (htmlMatch) {
    const at = htmlMatch.index + htmlMatch[0].length
    return html.slice(0, at) + injected + html.slice(at)
  }
  return injected + html
}

/** Заголовок Location ответа-редиректа → путь прокси (сохраняя относительные). */
export function rewriteLocation(location: string, scheme: string, host: string): string {
  if (/^https?:\/\//i.test(location)) return toProxyPath(location) ?? location
  if (location.startsWith("/")) return `${PROXY_PREFIX}/${scheme}/${host}${location}`
  return location
}

/** Хост валиден для прокси: имя/IP с опциональным портом, без метасимволов. */
export function isValidHost(host: string): boolean {
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(host)
}
export { PROXY_PREFIX }
