/**
 * Возврат «промахнувшихся» запросов встроенного браузера обратно в прокси.
 *
 * Страницы под /api/agent/browse/{scheme}/{host}/… отдаются БЕЗ переписывания
 * контента (см. lib/mcp-hub/browse-proxy.ts). Их корневые ссылки —
 * `<script src="/x.js">`, `fetch("/api/y")`, url(/z.png) в CSS — резолвятся
 * от origin хаба и прилетают сюда мимо префикса. Referer таких запросов
 * содержит адрес прокси-страницы: по нему восстанавливается целевой хост
 * и запрос отправляется 307-редиректом на свой префиксованный адрес.
 *
 * Почему 307, а не внутренний rewrite: редирект невидим для DOM — атрибуты
 * script.src/link.href остаются исходными («/_next/x.js»), какими их ждут
 * рантаймы фреймворков (Turbopack сверяет src чанка с зашитым base). Это
 * и делает браузер универсальным: хабу не нужно знать устройство страницы.
 * 307 (не 302) — чтобы POST/PUT с телом пережили редирект без смены метода.
 *
 * Запросы самого хаба не задеваются: их Referer — обычные страницы хаба,
 * без префикса прокси. Единственный «налог» — лишний хоп-редирект на каждый
 * корневой ресурс просматриваемой страницы; для дев-инструмента это ничто.
 */

import { type NextRequest, NextResponse } from "next/server"
import { cookieBrowseTarget, PROXY_PREFIX, refererBrowseTarget } from "@/lib/mcp-hub/browse-proxy"

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl
  // Уже префиксованные запросы — по назначению, в route-handler прокси.
  if (pathname.startsWith(`${PROXY_PREFIX}/`)) return NextResponse.next()

  const referer = req.headers.get("referer")
  let target = refererBrowseTarget(referer)

  // Referer-а нет вовсе (приватные режимы, расширения, промежуточные прокси
  // его режут) — используем cookie, которую route-handler прокси поставил
  // при выдаче HTML. Два предохранителя от захвата запросов самого хаба:
  // - referer есть, но без префикса → это точно страница хаба, cookie не трогаем;
  // - top-level навигации (sec-fetch-dest: document — адресная строка,
  //   перезагрузка вкладки хаба) не перенаправляем: иначе после просмотра
  //   сайта в браузере сам хаб перестал бы открываться напрямую.
  if (!target && !referer && req.headers.get("sec-fetch-dest") !== "document") {
    target = cookieBrowseTarget(req.headers.get("cookie"))
  }
  // A sandboxed page has Origin "null". External pages also cannot submit a
  // form to mutate the local hub API, even if they omit Referer. Requests for
  // proxied sites are redirected below and never reach the hub API.
  const origin = req.headers.get("origin")
  const host = req.headers.get("host")
  const ownOrigin = origin === req.nextUrl.origin ||
    (host !== null && origin === `${req.nextUrl.protocol}//${host}`)
  if (!target && origin && !ownOrigin &&
      pathname.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    return new NextResponse("cross-origin page cannot call hub APIs", { status: 403 })
  }
  if (!target) return NextResponse.next()

  const url = req.nextUrl.clone()
  url.pathname = `${PROXY_PREFIX}/${target}${pathname}`
  return NextResponse.redirect(url, 307)
}

export const config = {
  // Служебные пути самого Next-сервера хаба исключены: dev-клиент хаба
  // (HMR, оверлей) шлёт запросы к /_next со страниц хаба — их Referer без
  // префикса, но матчер экономит и сам вызов. ВАЖНО: /_next исключать нельзя,
  // если цель прокси — тоже Next-приложение? Нет: запросы «/_next/…» С
  // ПРЕФИКСОВАННЫМ Referer идут от просматриваемой страницы и обязаны попасть
  // в этот код — поэтому /_next в матчере оставлен.
  // Backup uploads stream directly to their guarded routes: Proxy would buffer
  // and truncate request bodies above Next's default 10 MB limit.
  matcher: ["/((?!favicon.ico|api/backup/|api/update(?:/|$)).*)"],
}
