import path from "node:path"
import fs from "node:fs"
import { toFileProxyPath } from "./browse-proxy"

/**
 * Canonical form for path comparison: resolve, strip trailing separators,
 * and on Windows lower-case + unify slashes (Windows paths are case-insensitive,
 * and tools may send "C:/x" while the user configured "c:\x").
 */
function isWindowsStylePath(p: string): boolean {
  // Буква диска ("C:\", "C:/") или UNC/device-путь ("\\server", "//server", "\\?\")
  return /^[a-zA-Z]:[\\/]/.test(p) || /^[\\/]{2}/.test(p)
}

function canonicalize(p: string): string {
  const win = process.platform === "win32" || isWindowsStylePath(p)
  // Для Windows-путей используем win32-семантику даже на Linux-хосте, иначе
  // path.resolve (posix) не распознает буквы диска и UNC и исказит нормализацию.
  let resolved = win ? path.win32.resolve(p) : path.posix.resolve(p)
  if (win) {
    resolved = resolved.replace(/\//g, "\\").toLowerCase()
  }
  // Trailing separator ("C:\dir\" or "/dir/") must not break prefix matching
  while (resolved.length > 1 && (resolved.endsWith("\\") || resolved.endsWith("/"))) {
    resolved = resolved.slice(0, -1)
  }
  return resolved
}

function isWithin(childCanonical: string, dirCanonical: string): boolean {
  if (childCanonical === dirCanonical) return true
  // Д64: корень диска ("C:\") после снятия хвостового разделителя превращается в "c:"
  // и перестаёт содержать "\", из-за чего разделитель определялся по path.sep — на
  // Linux-хосте это "/" и проверка "c:\x".startsWith("c:/") ложно ЗАПРЕЩАЛА доступ ко
  // всему диску, разрешённому целиком. Определяем стиль по самому пути, а не по хосту.
  const sep = /^[a-z]:$/i.test(dirCanonical) || dirCanonical.includes("\\") ? "\\" : "/"
  return childCanonical.startsWith(dirCanonical + sep)
}

/** Resolve every existing ancestor, including symlinks, before comparing paths.
 * The remaining suffix may not exist yet (for example a write_file target).
 * A dangling symlink is rejected rather than treated as an ordinary directory.
 */
function realCanonical(p: string): string | null {
  if (process.platform !== "win32" && isWindowsStylePath(p)) return canonicalize(p)
  let current = path.resolve(p)
  const suffix: string[] = []
  for (;;) {
    try {
      const real = fs.realpathSync.native(current)
      return canonicalize(path.join(real, ...suffix.reverse()))
    } catch {
      try {
        // A dangling link, loop or inaccessible existing node must fail closed.
        fs.lstatSync(current)
        return null
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null
      }
      const parent = path.dirname(current)
      if (parent === current) return null
      suffix.push(path.basename(current))
      current = parent
    }
  }
}

function withinRealPath(p: string, allowedDirectories: string[]): boolean {
  const resolved = realCanonical(p)
  return resolved !== null && allowedDirectories.some((dir) => {
    const root = realCanonical(dir)
    return root !== null && isWithin(resolved, root)
  })
}

/**
 * Validates that any absolute-path-looking strings inside tool call arguments
 * stay within the allowed directories. Returns the first violating path, or null.
 *
 * Пустой список директорий ЗАПРЕЩАЕТ все абсолютные пути и file://-адреса (раньше
 * здесь стоял ранний `return null` — fail-open, при котором пустой список пропускал
 * любой путь). Отдельная ветка для пустого списка не нужна: `allowed.some(...)`
 * ниже не найдёт ни одной разрешённой директории и отклонит путь сам.
 *
 * На практике readConfig подставляет [process.cwd()], если список пуст, поэтому
 * это защита на случай прямого вызова с пустым списком.
 */
export function findDisallowedPath(
  args: unknown,
  allowedDirectories: string[],
  dirsEnforced = true,
): string | null {
  // Галочка снята — правила по директориям не применяются: разрешены все диски и
  // любые file://-адреса. Сам список сохраняется и снова начнёт действовать,
  // когда галочку вернут.
  if (!dirsEnforced) return null

  const check = (value: unknown): string | null => {
    if (typeof value === "string") {
      // Многострочная строка — это содержимое (content у write_file, текст,
      // код), а не путь: пути в аргументах инструментов однострочные. Без
      // этого содержимое, начинающееся с "// комментария", ловилось UNC-
      // эвристикой и вызов блокировался с «Доступ запрещён: путь "<весь
      // текст файла>"». Обход guard'а через "\n" в пути не страшен: это лишь
      // первый рубеж, вложенный filesystem-сервер проверяет пути сам.
      if (value.includes("\n") || value.includes("\r")) return null
      // file:// URL — это тоже путь к локальному файлу (например, браузерный
      // инструмент navigate_page("file:///etc/passwd") читает диск в обход
      // filesystem-сервера). Извлекаем путь и проверяем как обычный путь.
      const fileUrlPath = extractFileUrlPath(value)
      if (fileUrlPath !== null) {
        const ok = withinRealPath(fileUrlPath, allowedDirectories)
        return ok ? null : value
      }
      if (looksLikeAbsolutePath(value)) {
        const ok = withinRealPath(value, allowedDirectories)
        if (!ok) return value
      } else if (looksLikeRelativeTraversal(value)) {
        // Relative ".." traversal: the hub can't know the downstream server's cwd,
        // so reject it outright instead of relying on the downstream server's own guard.
        return value
      }
      return null
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = check(item)
        if (hit) return hit
      }
      return null
    }
    if (value && typeof value === "object") {
      for (const v of Object.values(value as Record<string, unknown>)) {
        const hit = check(v)
        if (hit) return hit
      }
    }
    return null
  }

  return check(args)
}

/**
 * "file:///C:/x" -> "C:/x", "file:///etc/passwd" -> "/etc/passwd".
 * Возвращает null, если строка — не file:// URL.
 */
function extractFileUrlPath(value: string): string | null {
  if (!/^file:\/\//i.test(value.trim())) return null
  try {
    const url = new URL(value.trim())
    let pathname = decodeURIComponent(url.pathname)
    // UNC file URL: "file://server/share/x" -> "\\server\share\x". Хост нельзя
    // терять, иначе путь схлопывается в "/share/x" и обходит проверку.
    if (url.host) {
      return `\\\\${url.host}${pathname.replace(/\//g, "\\")}`
    }
    // Windows: URL.pathname для file:///C:/x — это "/C:/x", убираем ведущий слэш
    if (/^\/[a-zA-Z]:[\\/]/.test(pathname)) pathname = pathname.slice(1)
    return pathname
  } catch {
    // Некорректный URL — на всякий случай считаем его подозрительным путём
    return value.replace(/^file:\/\//i, "")
  }
}

function looksLikeAbsolutePath(value: string): boolean {
  // Ignore things that are clearly URL paths passed alongside a scheme elsewhere
  if (value.includes("://")) return false
  // Windows UNC / device paths: "\\server\share\...", "\\?\C:\...", "\\.\...",
  // а также их вариант с прямыми слэшами "//server/share/...". Такие пути
  // раньше проскакивали мимо guard'а на Windows — теперь считаем абсолютными и
  // проверяем на вхождение в разрешённые директории (обычно локальные, поэтому
  // сетевой/UNC-путь будет отклонён).
  //
  // Вариант с обратными слэшами — почти наверняка путь, оставляем широким.
  if (/^\\{2}[^\\/]/.test(value)) return true
  // Вариант с прямыми слэшами требует форму хост/сегмент ("//server/share"):
  // иначе однострочный код-комментарий "//TODO: ..." или "// заметка"
  // принимался за UNC-путь и вызов блокировался ложным «Доступ запрещён».
  // В хосте не бывает пробелов — "//see the docs" не путь.
  if (/^\/{2}[^\\/\s]+[\\/][^\\/\s]/.test(value)) return true
  // Windows absolute path: "C:\..." or "C:/..."
  if (/^[a-zA-Z]:[\\/]/.test(value)) return true
  // Unix absolute path with at least one segment
  if (!value.startsWith("/")) return false
  if (value.startsWith("//")) return false
  if (value.length < 2) return false
  return true
}

function looksLikeRelativeTraversal(value: string): boolean {
  // Matches "..", "../x", "x/../y" — path-like strings escaping upward
  if (value.includes("://")) return false
  return value === ".." || value.startsWith("../") || value.includes("/../") || value.endsWith("/..")
}

export function isPathAllowed(p: string, allowedDirectories: string[]): boolean {
  return withinRealPath(p, allowedDirectories)
}

/**
 * Разрешённые сайты (origin'ы) для браузерных/сетевых инструментов.
 *
 * Ищет в аргументах вызова http(s)-URL, не входящие в allowlist. Возвращает
 * первый нарушающий URL или null.
 *
 * Пустой список ЗАПРЕЩАЕТ любые http(s)-адреса, без исключений для localhost.
 * Раньше он означал «разрешено всё» — fail-open, при котором проходили и внешние
 * сайты, и облачные метаданные 169.254.169.254 (готовая цель для SSRF).
 *
 * Работа с локальными файлами при пустом списке не страдает: file://-адреса
 * проверяются отдельно, по списку разрешённых директорий (см. findDisallowedPath),
 * и сюда не попадают вовсе.
 *
 * Формат записей allowlist:
 * - "http://localhost:3000" — точный origin (схема + хост + порт)
 * - "localhost:3000"        — хост+порт, любая схема http/https
 * - "example.com"           — хост, любой порт и схема
 * - "*.example.com"         — хост и все его поддомены
 */
export function findDisallowedOrigin(
  args: unknown,
  allowedOrigins: string[],
  originsEnforced = true,
): string | null {
  // Галочка снята — правила по сайтам не применяются вовсе, любой адрес разрешён.
  if (!originsEnforced) return null
  // Список из одних нечитаемых записей приравниваем к пустому: правил нет, значит
  // разрешать нечего. Иначе опечатка в единственной записи молча открыла бы всё.
  const rules = allowedOrigins.map(parseOriginRule).filter((r): r is OriginRule => r !== null)

  const check = (value: unknown): string | null => {
    if (typeof value === "string") {
      const trimmed = value.trim()
      if (!/^https?:\/\//i.test(trimmed)) return null
      let url: URL
      try {
        url = new URL(trimmed)
      } catch {
        return null
      }
      const ok = rules.some((rule) => matchesRule(url, rule))
      return ok ? null : value
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = check(item)
        if (hit) return hit
      }
      return null
    }
    if (value && typeof value === "object") {
      for (const v of Object.values(value as Record<string, unknown>)) {
        const hit = check(v)
        if (hit) return hit
      }
    }
    return null
  }

  return check(args)
}

interface OriginRule {
  scheme: string | null // null = любая http/https
  host: string // без "*.": хост в нижнем регистре
  wildcard: boolean // true = разрешены и поддомены
  port: string | null // null = любой порт
}

function parseOriginRule(entry: string): OriginRule | null {
  let raw = entry.trim().toLowerCase()
  if (!raw) return null
  let scheme: string | null = null
  const schemeMatch = raw.match(/^(https?):\/\//)
  if (schemeMatch) {
    scheme = schemeMatch[1]
    raw = raw.slice(schemeMatch[0].length)
  }
  // Отбрасываем путь, если пользователь вставил полный URL
  raw = raw.split("/")[0]
  let wildcard = false
  if (raw.startsWith("*.")) {
    wildcard = true
    raw = raw.slice(2)
  }
  const portMatch = raw.match(/^(.+?):(\d+)$/)
  const host = portMatch ? portMatch[1] : raw
  const port = portMatch ? portMatch[2] : scheme ? defaultPort(scheme) : null
  if (!host) return null
  return { scheme, host, wildcard, port: portMatch ? port : scheme ? port : null }
}

function defaultPort(scheme: string): string {
  return scheme === "https" ? "443" : "80"
}

function matchesRule(url: URL, rule: OriginRule): boolean {
  const scheme = url.protocol.replace(":", "")
  if (rule.scheme && scheme !== rule.scheme) return false
  const host = url.hostname.toLowerCase()
  if (rule.wildcard) {
    if (host !== rule.host && !host.endsWith("." + rule.host)) return false
  } else if (host !== rule.host) {
    return false
  }
  if (rule.port !== null) {
    const urlPort = url.port || defaultPort(scheme)
    if (urlPort !== rule.port) return false
  }
  return true
}

/**
 * В URLPattern символы ":", "*", "?", "{", "}", "(", ")", "+" — синтаксис (группы,
 * подстановки, регулярки), а не литералы. Пути вроде "C:\dir" или "/a(b)" без
 * экранирования либо выбросят исключение при разборе, либо совпадут не с тем, что
 * ожидает пользователь, поэтому экранируем их обратным слэшем.
 */
function escapeUrlPatternLiteral(value: string): string {
  return value.replace(/[:*?{}()+\\]/g, (ch) => "\\" + ch)
}

/**
 * Превращает разрешённую директорию в URLPattern для file://-адресов.
 *
 * Нужно для браузерных серверов, которые фильтруют трафик на сетевом уровне
 * (chrome-devtools-mcp --allowedUrlPattern): hub-guard проверяет только аргументы
 * вызова, а подресурсы страницы (<img src>, fetch внутри evaluate) идут напрямую
 * из браузера и до хаба не доходят.
 *
 * Возвращает ДВА паттерна: саму директорию и всё её содержимое — URLPattern не
 * покрывает "/dir" паттерном "/dir/*".
 */
function dirToFileUrlPatterns(dir: string): string[] {
  // Windows-путь "C:\a\b" в file://-URL выглядит как "file:///C:/a/b"
  const withSlashes = dir.replace(/\\/g, "/")
  const absolute = withSlashes.startsWith("/") ? withSlashes : "/" + withSlashes
  const trimmed = absolute.length > 1 ? absolute.replace(/\/+$/, "") : absolute
  const escaped = escapeUrlPatternLiteral(trimmed)
  return [`file://${escaped}`, `file://${escaped}/*`]
}

/**
 * Превращает запись списка разрешённых сайтов в URLPattern'ы.
 *
 * Разбор делегирован parseOriginRule — тому же, что использует hub-guard, чтобы
 * сетевой фильтр браузера и проверка аргументов не разошлись в трактовке записей.
 * Одна запись может дать несколько паттернов: без схемы это http и https, а
 * "*.example.com" покрывает и сам домен, и поддомены.
 *
 * Возвращает пустой массив для нечитаемой записи (её просто нечего разрешать).
 */
function originEntryToUrlPatterns(entry: string): string[] {
  const rule = parseOriginRule(entry)
  if (!rule) return []
  const schemes = rule.scheme ? [rule.scheme] : ["http", "https"]
  const hosts = rule.wildcard ? [rule.host, `*.${rule.host}`] : [rule.host]
  const port = rule.port ?? "*"
  const patterns: string[] = []
  for (const scheme of schemes) {
    for (const host of hosts) {
      // Хост не экранируем: "*" в поддоменах — намеренная подстановка URLPattern.
      patterns.push(`${scheme}://${host}:${port}/*`)
    }
  }
  return patterns
}

/**
 * Подстановка «любой file://-адрес» для снятой галочки директорий.
 *
 * Замер URLPattern: покрывает file:///etc/passwd, file:///C:/x и UNC-адрес
 * file://server/share/x, но НЕ совпадает с http(s) — сайты остаются под своей
 * галочкой. Вариант с тремя слэшами отвергнут замером: UNC он не покрывает.
 */
const ANY_FILE_URL_PATTERN = "file://*"

/**
 * Хосты файлового прокси хаба. Оба loopback-имени: менеджер переписывает цели
 * на 127.0.0.1, но модель может передать прокси-адрес и через localhost.
 * Порт в паттернах — подстановка "*": фильтр строится при старте сервера,
 * а порт хаба знает только рантайм; чужой сервис на другом порту loopback
 * не пройдёт по префиксу пути /api/agent/browse/file/<директория>.
 */
const FILE_PROXY_HOSTS = ["127.0.0.1", "localhost"]

/**
 * Превращает разрешённую директорию в URLPattern'ы её файлового прокси
 * (/api/agent/browse/file/<путь>) на хостах хаба.
 *
 * Зачем: менеджер переписывает локальные цели навигации на прокси хаба, но
 * сетевой фильтр браузера (--allowedUrlPattern) строится из file://-паттернов
 * и сайтов — прокси-адрес он резал своим blocklist'ом (наблюдалось вживую:
 * «Navigation … is blocked by blocklist/allowlist rules»). Паттерны зеркалят
 * правило директорий; сам прокси при этом дополнительно проверяет путь по тем
 * же разрешённым директориям, так что фильтр здесь — не единственный рубеж.
 *
 * Как и dirToFileUrlPatterns, отдаёт пары «сама директория» и «её содержимое»:
 * URLPattern не покрывает "/dir" паттерном "/dir/*".
 */
export function dirToFileProxyUrlPatterns(dir: string): string[] {
  const proxyPath = toFileProxyPath(dir).replace(/\/+$/, "")
  const escaped = escapeUrlPatternLiteral(proxyPath)
  return FILE_PROXY_HOSTS.flatMap((host) => [
    `http://${host}:*${escaped}`,
    `http://${host}:*${escaped}/*`,
  ])
}

/**
 * Полный список URLPattern'ов для браузерного сервера: локальные файлы плюс
 * разрешённые сайты.
 *
 * Пустой список сайтов означает «только file://» — ровно то же правило, что и у
 * findDisallowedOrigin, но применённое к реальному трафику.
 *
 * Галочки независимы: dirsEnforced отвечает за file://, originsEnforced — за
 * http(s)-адреса.
 */
export function buildAllowedUrlPatterns(
  allowedDirectories: string[],
  allowedOrigins: string[],
  originsEnforced = true,
  dirsEnforced = true,
): string[] {
  // Сняты ОБЕ галочки — ограничивать нечего. Пустой список паттернов означает, что
  // вызывающий код не передаст браузеру ни одного флага фильтра, то есть включится
  // его штатный режим «всё разрешено». Это надёжнее, чем перечислять подстановку на
  // каждую возможную схему и надеяться, что ни одна не забыта.
  if (!originsEnforced && !dirsEnforced) return []
  const patterns = [
    // Галочка директорий снята: любой локальный файл вместо списка директорий.
    ...(dirsEnforced ? allowedDirectories.flatMap(dirToFileUrlPatterns) : [ANY_FILE_URL_PATTERN]),
    // Файловый прокси хаба для тех же директорий (или любого файла при снятой
    // галочке): менеджер переписывает локальные цели навигации на этот прокси.
    ...(dirsEnforced
      ? allowedDirectories.flatMap(dirToFileProxyUrlPatterns)
      : FILE_PROXY_HOSTS.map((host) => `http://${host}:*/api/agent/browse/file/*`)),
    ...(originsEnforced
      ? allowedOrigins.flatMap(originEntryToUrlPatterns)
      : // Галочка сайтов снята: разрешаем любой сайт. Диск это не открывает —
        // подстановка по схеме http/https с file://-адресом не совпадает.
        ["http://*:*/*", "https://*:*/*"]),
  ]
  // Дубли не ломают фильтр, но раздувают командную строку дочернего процесса.
  return [...new Set(patterns)]
}
