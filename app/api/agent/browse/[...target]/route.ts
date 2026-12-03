/**
 * Серверный прокси встроенного браузера. Смысл и схема адреса — в
 * lib/mcp-hub/browse-proxy.ts (коротко: iframe напрямую ломают mixed
 * content и «не тот localhost»; сервер хаба видит песочные dev-серверы и
 * отдаёт страницы через origin хаба, срезая запреты на встраивание).
 */

import { promises as fs } from "node:fs"
import path from "node:path"
import http from "node:http"
import https from "node:https"
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib"
import type { NextRequest } from "next/server"
import {
  BROWSE_TARGET_COOKIE,
  injectConsoleCapture,
  isValidHost,
  isWindowsPath,
  rewriteLocation,
  toFileProxyPath,
} from "@/lib/mcp-hub/browse-proxy"
import { readHubConfig } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { BrowseTargetError, validateBrowseTarget } from "@/lib/mcp-hub/agent/browse-network"
import { isPathAllowed } from "@/lib/mcp-hub/path-guard"

export const dynamic = "force-dynamic"

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/**
 * Обёртка страниц файлового режима: тёмная, моноширинная — как консоль.
 * Это СОБСТВЕННЫЕ страницы хаба (чужой контент прокси не стилизует),
 * поэтому тонкий тёмный скроллбар задаётся здесь локально; color-scheme:dark
 * делает тёмным и сам корневой скроллбар вьюпорта.
 */
function filePage(title: string, body: string): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
      :root{color-scheme:dark}
      *{scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.15) transparent}
      *::-webkit-scrollbar{width:8px;height:8px}
      *::-webkit-scrollbar-thumb{background:rgba(255,255,255,.15);border-radius:4px}
      body{font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;background:#0a0a0a;color:#d4d4d4;margin:0;padding:20px 24px}
      a{color:#7dd3fc;text-decoration:none}a:hover{text-decoration:underline}
      h1{font-size:13px;color:#888;font-weight:400;margin:0 0 14px;word-break:break-all}
      table{border-collapse:collapse;width:100%}td{padding:2px 16px 2px 0;vertical-align:top;white-space:nowrap}
      td:first-child{width:100%;white-space:normal;word-break:break-all}
      .size{color:#666;text-align:right}pre{white-space:pre-wrap;word-break:break-all;margin:0}
      .err{color:#f87171}
    </style></head><body>${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  )
}

const TEXT_EXT = /\.(txt|md|json|jsonc|js|mjs|cjs|ts|tsx|jsx|css|scss|html|htm|xml|svg|yaml|yml|toml|ini|env|sh|bash|py|rb|go|rs|java|c|h|cpp|sql|log|lock|gitignore|conf)$/i
const IMG_MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".ico": "image/x-icon", ".bmp": "image/bmp", ".avif": "image/avif",
}
/**
 * Ассеты, которые страница подтягивает сама (<link>, <script>, <audio>…) —
 * отдаются сырыми с правильным MIME, а не обёрнутыми в страницу-просмотрщик:
 * отрендеренный HTML тянет style.css относительной ссылкой через эту же
 * файловую схему, и CSS, завёрнутый в HTML-обёртку, молча не применился бы.
 */
const ASSET_MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".mp4": "video/mp4", ".webm": "video/webm",
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json",
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/**
 * Файловый режим: листинг папки или содержимое файла с машины хаба.
 *
 * Доступ ограничен ТЕМ ЖЕ path-guard'ом, что и файловые инструменты хаба
 * (allowedDirectories + dirsEnforced из конфига): API хаба не аутентифицирован,
 * и без границы этот маршрут отдавал бы ~/.ssh или auth.local.json любому,
 * у кого открывается страница хаба — заметно шире, чем видит сам агент.
 * Снятая галочка директорий (dirsEnforced=false) открывает любой путь — ровно
 * как она уже работает для браузерных MCP-инструментов (см. config.ts).
 */
async function serveFile(fsPath: string, sourceView = false): Promise<Response> {
  const cfg = readHubConfig()
  if (cfg.dirsEnforced && !isPathAllowed(fsPath, cfg.allowedDirectories)) {
    return filePage(
      fsPath,
      `<h1>${esc(fsPath)}</h1><p class="err">путь вне разрешённых директорий хаба</p>` +
        `<p>Разрешено: ${cfg.allowedDirectories.map((d) => `<a href="${toFileProxyPath(d)}">${esc(d)}</a>`).join(" · ") || "ничего"}</p>`,
    )
  }
  // Resolve the real name too: an allowed symlink must not alias a secret.
  try {
    if (/(^|[\\/])auth\.local\.json$/i.test(await fs.realpath(fsPath))) {
      return filePage(fsPath, `<h1>${esc(fsPath)}</h1><p class="err">файл с секретами хаба — не отдаётся</p>`)
    }
  } catch { /* the stat below reports a missing or inaccessible path */ }
  // Секреты хаба лежат ВНУТРИ разрешённой папки проекта — общий guard их
  // пропустил бы. Точечный запрет: токены (auth.local.json) в браузере не нужны.
  if (/(^|[\\/])auth\.local\.json$/i.test(fsPath)) {
    return filePage(fsPath, `<h1>${esc(fsPath)}</h1><p class="err">файл с секретами хаба — не отдаётся</p>`)
  }
  let st
  try {
    st = await fs.stat(fsPath)
  } catch {
    return filePage(fsPath, `<h1>${esc(fsPath)}</h1><p class="err">не найдено или нет доступа</p>`)
  }

  if (st.isDirectory()) {
    const entries = await fs.readdir(fsPath, { withFileTypes: true })
    // Папки сверху, внутри групп — по алфавиту: как в файловых менеджерах.
    entries.sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name))
    const parent = path.dirname(fsPath)
    const rows = await Promise.all(
      entries.map(async (e) => {
        const full = path.join(fsPath, e.name)
        const href = toFileProxyPath(full)
        const size = e.isDirectory() ? "" : fmtSize((await fs.stat(full).catch(() => null))?.size ?? 0)
        // У HTML основная ссылка рендерит страницу; исходник — отдельной ссылкой.
        const src = /\.(html|htm)$/i.test(e.name) ? ` <a class="size" href="${href}?source=1">исходник</a>` : ""
        return `<tr><td><a href="${href}">${e.isDirectory() ? "📁" : "📄"} ${esc(e.name)}${e.isDirectory() ? "/" : ""}</a>${src}</td><td class="size">${size}</td></tr>`
      }),
    )
    const up = parent !== fsPath ? `<tr><td><a href="${toFileProxyPath(parent)}">⬆︎ ..</a></td><td></td></tr>` : ""
    return filePage(fsPath, `<h1>${esc(fsPath)}</h1><table>${up}${rows.join("")}</table>`)
  }

  // Файл: HTML РЕНДЕРИТСЯ (как file:// в обычном браузере — иначе агент пишет
  // игру, а пользователь видит исходник), картинки и ассеты — сырыми со своим
  // MIME, прочий текст — в <pre>-просмотрщике, крупное и бинарное — не грузим.
  const ext = path.extname(fsPath).toLowerCase()
  if (IMG_MIME[ext]) {
    const buf = await fs.readFile(fsPath)
    return new Response(new Uint8Array(buf), { headers: { "content-type": IMG_MIME[ext] } })
  }
  if (ext === ".html" || ext === ".htm") {
    if (st.size > 8 * 1024 * 1024) {
      return filePage(fsPath, `<h1>${esc(fsPath)}</h1><p class="err">файл крупный (${fmtSize(st.size)}) — открывать целиком в браузере не буду</p>`)
    }
    // ?source=1 — принудительный просмотр исходника (даём ссылкой из листинга).
    if (sourceView) {
      const buf = await fs.readFile(fsPath)
      return filePage(fsPath, `<h1>${esc(fsPath)} · ${fmtSize(st.size)}</h1><pre>${esc(buf.toString("utf-8"))}</pre>`)
    }
    const html = await fs.readFile(fsPath, "utf-8")
    // Перехватчик консоли — как у http-страниц: логи и ошибки игры видны
    // в панели «Консоль» встроенного браузера. Относительные ссылки страницы
    // (style.css, game.js) резолвятся под этой же файловой схемой сами.
    return new Response(injectConsoleCapture(html), {
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  }
  if (ASSET_MIME[ext]) {
    if (st.size > 32 * 1024 * 1024) {
      return filePage(fsPath, `<h1>${esc(fsPath)}</h1><p class="err">файл крупный (${fmtSize(st.size)})</p>`)
    }
    const buf = await fs.readFile(fsPath)
    return new Response(new Uint8Array(buf), { headers: { "content-type": ASSET_MIME[ext] } })
  }
  if (st.size > 2 * 1024 * 1024) {
    return filePage(fsPath, `<h1>${esc(fsPath)}</h1><p class="err">файл крупный (${fmtSize(st.size)}) — открывать целиком в браузере не буду</p>`)
  }
  const buf = await fs.readFile(fsPath)
  const isText = TEXT_EXT.test(fsPath) || !buf.subarray(0, 1024).includes(0)
  if (!isText) {
    return filePage(fsPath, `<h1>${esc(fsPath)}</h1><p class="err">бинарный файл (${fmtSize(st.size)})</p>`)
  }
  return filePage(fsPath, `<h1>${esc(fsPath)} · ${fmtSize(st.size)}</h1><pre>${esc(buf.toString("utf-8"))}</pre>`)
}

/** Заголовки ответа, которые НЕ пробрасываем: анти-iframe и транспортные. */
const STRIP_HEADERS = new Set([
  "x-frame-options",
  "content-security-policy",
  "content-security-policy-report-only",
  "content-encoding", // fetch уже распаковал тело
  "content-length", // длина меняется после переписывания ссылок
  "transfer-encoding",
  "strict-transport-security", // не навязываем HSTS домену хаба
  "set-cookie", // куки чужого хоста на домене хаба — мусор и риск
])

const MAX_REQUEST = 1024 * 1024
const MAX_RESPONSE = 16 * 1024 * 1024
const TIMEOUT_MS = 15_000

async function limitedBody(req: NextRequest): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined
  if (Number(req.headers.get("content-length")) > MAX_REQUEST) throw new BrowseTargetError("тело запроса слишком велико")
  const reader = req.body?.getReader()
  if (!reader) return undefined
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_REQUEST) throw new BrowseTargetError("тело запроса слишком велико")
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks)
}

/** Pins the validated DNS address for the actual connection (including TLS SNI). */
async function fetchPinned(
  target: Awaited<ReturnType<typeof validateBrowseTarget>>,
  req: NextRequest,
  headers: Record<string, string>,
  body: Buffer | undefined,
): Promise<Response> {
  const { url, address } = target
  const transport = url.protocol === "https:" ? https : http
  return new Promise((resolve, reject) => {
    const outgoing = transport.request(url, {
      method: req.method,
      headers,
      signal: req.signal,
      timeout: TIMEOUT_MS,
      lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
    }, (incoming) => {
      const chunks: Buffer[] = []
      let size = 0
      incoming.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_RESPONSE) {
          outgoing.destroy(new BrowseTargetError("ответ сайта слишком велик"))
          return
        }
        chunks.push(chunk)
      })
      incoming.on("end", () => {
        const responseHeaders = new Headers()
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (value !== undefined) responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : value)
        }
        try {
          let content = Buffer.concat(chunks)
          const encoding = responseHeaders.get("content-encoding")?.toLowerCase()
          if (encoding === "gzip") content = gunzipSync(content, { maxOutputLength: MAX_RESPONSE })
          else if (encoding === "br") content = brotliDecompressSync(content, { maxOutputLength: MAX_RESPONSE })
          else if (encoding === "deflate") content = inflateSync(content, { maxOutputLength: MAX_RESPONSE })
          else if (encoding && encoding !== "identity") throw new BrowseTargetError("неподдерживаемое сжатие ответа")
          responseHeaders.delete("content-encoding")
          responseHeaders.delete("content-length")
          const status = incoming.statusCode ?? 502
          resolve(new Response(req.method === "HEAD" || status === 204 || status === 205 || status === 304
            ? null : new Uint8Array(content), { status, headers: responseHeaders }))
        } catch (error) { reject(error) }
      })
      incoming.on("error", reject)
    })
    outgoing.on("timeout", () => outgoing.destroy(new Error("таймаут запроса")))
    outgoing.on("error", reject)
    outgoing.end(body)
  })
}

/**
 * Общий обработчик ВСЕХ HTTP-методов. Прокси обязан пропускать не только
 * GET: страницы внутри встроенного браузера живут на fetch-мутациях
 * (POST «создать чат», PATCH, DELETE, отправка форм) — когда роут
 * экспортировал один GET, Next отвечал на них 405, и кнопки страниц
 * «молча не работали». Метод, тело и content-type пробрасываются как есть.
 */
async function handle(req: NextRequest, ctx: { params: Promise<{ target: string[] }> }) {
  const denied = await guardDashboardRequest(req)
  if (denied) return denied
  const { target } = await ctx.params
  const [scheme, host, ...rest] = target
  // Файловая схема: /api/agent/browse/file/{абсолютный-путь}. На Windows
  // путь начинается с буквы диска («C:/…») и корневой слэш ему противопоказан;
  // нормализация — платформенная (path, не path.posix), чтобы «..» схлопнулся
  // по правилам той ОС, где хаб реально запущен. Только чтение: GET/HEAD.
  if (scheme === "file") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("файловая схема — только чтение", { status: 405 })
    }
    const joined = [host, ...rest].map((s) => decodeURIComponent(s)).join("/")
    const fsPath = path.normalize(isWindowsPath(joined) ? joined : `/${joined}`)
    return serveFile(fsPath, req.nextUrl.searchParams.get("source") === "1")
  }
  if ((scheme !== "http" && scheme !== "https") || !host || !isValidHost(host)) {
    return new Response("прокси: адрес вида /api/agent/browse/{http|https|file}/{host-или-путь}", { status: 400 })
  }
  const url = `${scheme}://${host}/${rest.join("/")}${req.nextUrl.search}`

  // Заголовки запроса — пробрасываем содержательные, НЕ пробрасываем
  // хостовые/транспортные (host, connection, cookie хаба чужому серверу
  // не принадлежит; content-length пересчитает fetch).
  const fwdHeaders: Record<string, string> = {
    accept: req.headers.get("accept") ?? "*/*",
    "accept-language": req.headers.get("accept-language") ?? "",
    "user-agent": req.headers.get("user-agent") ?? "mcp-hub-browser",
    "accept-encoding": "identity",
  }
  const reqContentType = req.headers.get("content-type")
  if (reqContentType) fwdHeaders["content-type"] = reqContentType

  // Тело: у GET/HEAD его нет, у остальных читаем целиком (страницы шлют
  // JSON/формы — компактные; стримить с duplex сложнее и не нужно).
  // DNS is checked and pinned before the socket opens. Redirects are returned
  // through this route and get the same check on every hop.
  // статусе — без catch сбой ушёл бы в unhandledRejection, а пользователь
  // увидел бы вечный спиннер iframe без объяснения.
  let upstream: Response
  try {
    const destination = await validateBrowseTarget(url, readHubConfig())
    const body = await limitedBody(req)
    upstream = await fetchPinned(destination, req, fwdHeaders, body)
  } catch (e) {
    if (e instanceof BrowseTargetError) {
      return new Response(e.message, { status: e.message.includes("велик") ? 413 : 403 })
    }
    const msg = e instanceof Error ? e.message : String(e)
    return new Response(
      `<!doctype html><meta charset="utf-8"><body style="font:13px ui-monospace,monospace;padding:24px;color:#888">` +
        `не удалось открыть <b>${url.replace(/</g, "&lt;")}</b>: ${msg.replace(/</g, "&lt;")}</body>`,
      { status: 502, headers: { "content-type": "text/html; charset=utf-8" } },
    )
  }

  const headers = new Headers()
  upstream.headers.forEach((v, k) => {
    if (!STRIP_HEADERS.has(k.toLowerCase())) headers.set(k, v)
  })

  // Редиректы: Location должен вести обратно в прокси, иначе iframe утечёт
  // на прямой адрес и снова упрётся в mixed content.
  if (upstream.status >= 300 && upstream.status < 400) {
    const loc = upstream.headers.get("location")
    if (loc) headers.set("location", rewriteLocation(loc, scheme, host))
    return new Response(null, { status: upstream.status, headers })
  }

  const contentType = upstream.headers.get("content-type") ?? ""
  // Контент НЕ переписывается: ссылки страницы (включая корневые «/x»)
  // остаются нетронутыми, промахнувшиеся мимо префикса запросы возвращает
  // в прокси proxy.ts 307-редиректом по Referer. Единственное вмешательство —
  // перехватчик консоли в HTML (для панели «консоль браузера» в сплите);
  // он поведения страницы не меняет.
  if (/text\/html/i.test(contentType)) {
    const text = await upstream.text()
    // Запоминаем цель в cookie: запасной канал для proxy.ts на случай, когда
    // браузер/инфраструктура режет Referer у запросов этой страницы. Lax
    // достаточно (всё same-origin), HttpOnly — JS страницы её видеть не должен.
    headers.append(
      "set-cookie",
      `${BROWSE_TARGET_COOKIE}=${encodeURIComponent(`${scheme}/${host}`)}; Path=/; SameSite=Lax; HttpOnly`,
    )
    return new Response(injectConsoleCapture(text), { status: upstream.status, headers })
  }
  return new Response(upstream.body, { status: upstream.status, headers })
}

export {
  handle as GET,
  handle as POST,
  handle as PUT,
  handle as PATCH,
  handle as DELETE,
  handle as HEAD,
  handle as OPTIONS,
}
