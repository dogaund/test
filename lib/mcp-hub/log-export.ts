/**
 * Выгрузка журнала одним файлом — чтобы отчёт об упавшем сервере можно было прислать
 * целиком, а не пересказывать по памяти.
 *
 * Зачем понадобилось (Д66): на этой машине браузерные серверы неработоспособны, codemod
 * несовместим с системной glibc, а проверить поведение на Windows нечем. Разбирать такие
 * отказы по описанию словами бессмысленно — нужен исходный текст ошибки, команда запуска
 * и сведения об ОС.
 *
 * Три решения, каждое из-за конкретной ловушки:
 *
 * 1. Отчёт собирается на СЕРВЕРЕ, а не из состояния страницы. Дашборд запрашивает
 *    `?limit=200`, тогда как в памяти хранится до 500 записей: выгрузка из готового
 *    состояния молча теряла бы больше половины журнала — ровно самые старые записи, где
 *    обычно и лежит первопричина падения при запуске.
 * 2. Записи идут от старых к новым, хотя `logger.list` отдаёт наоборот (для UI). В файле
 *    читать историю сверху вниз естественнее, и порядок подписан в заголовке, чтобы его
 *    не пришлось угадывать.
 * 3. Секреты вырезаются. Сейчас в конфиге их нет, но ключ к context7 или токен GitHub
 *    добавляются в `args`/`env` штатным образом, а отчёт по своей задаче уходит наружу.
 *    Маскировка на всякий случай дешевле разбора утечки.
 */

import type { HubSnapshot, LogEntry, ServerSnapshot } from "./types"

/** Чем заменяем найденный секрет: видно, что он был, но значения нет. */
const HIDDEN = "«скрыто»"

/**
 * Имена, при которых значение считаем секретом.
 *
 * `key` намеренно с границей слова: иначе под маску попали бы безобидные `--keyword` и
 * `monkey`, и отчёт стал бы нечитаемым — а бесполезный отчёт не лучше утёкшего. Тест это
 * и поймал: первая версия шаблона превращала `--keyword monkey` в `--keyword «скрыто»`.
 */
const SECRET_NAME = /(?:api[-_]?key|\bkey\b|token|secret|password|passwd|credential|auth)/i

/** Известные префиксы токенов: их видно и без имени переменной. */
const SECRET_PREFIX = /\b(?:ghp_|gho_|ghu_|ghs_|github_pat_|sk-|xoxb-|xoxp-|AIza)[A-Za-z0-9_-]{8,}/g

/**
 * Убирает секреты из произвольной строки.
 *
 * Обрабатываются три формы, в которых секрет реально попадает в конфиг и в логи:
 * `KEY=значение`, `--api-key значение` и токен с узнаваемым префиксом.
 */
export function redactSecrets(text: string): string {
  if (!text) return text
  let out = text
  // KEY=value / KEY: value — значение без кавычек до пробела.
  out = out.replace(
    /([A-Za-z0-9_.-]*(?:api[-_]?keys?|keys?|tokens?|secrets?|passwords?|passwd|credentials?|auth)(?![A-Za-z]))(\s*[=:]\s*)(["']?)[^\s"']+\3/gi,
    (_m, name, sep, quote) => `${name}${sep}${quote}${HIDDEN}${quote}`,
  )
  // --api-key value: флаг и значение разделены пробелом.
  out = out.replace(
    /(--[A-Za-z0-9-]*?(?:api[-_]?keys?|keys?|tokens?|secrets?|passwords?|credentials?|auth)(?![A-Za-z])\s+)\S+/gi,
    `$1${HIDDEN}`,
  )
  // Токены с узнаваемым префиксом — даже когда имени переменной рядом нет.
  out = out.replace(SECRET_PREFIX, HIDDEN)
  return out
}

/** Маскирует аргументы запуска, сохраняя структуру команды. */
export function redactArgs(args: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    // Отдельный проход по парам «--flag value»: внутри одной строки такое не поймать.
    if (/^--/.test(arg) && SECRET_NAME.test(arg) && !arg.includes("=") && i + 1 < args.length) {
      out.push(arg, HIDDEN)
      i++
      continue
    }
    out.push(redactSecrets(arg))
  }
  return out
}

/** Сведения о среде: на них опирается разбор отказов, специфичных для ОС. */
export interface ExportEnvironment {
  platform: string
  release: string
  arch: string
  nodeVersion: string
  hubVersion: string
}

const LEVEL_LABEL: Record<LogEntry["level"], string> = {
  debug: "DEBUG",
  info: "инфо ",
  warn: "ВНИМ ",
  error: "ОШИБКА",
}

/** Время в ISO без миллисекунд: сортируемо и однозначно в любом часовом поясе. */
function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z").replace(/\.\d{3}Z$/, "Z")
}

/**
 * Собирает текстовый отчёт.
 *
 * @param entries Записи в порядке от НОВЫХ к старым (как отдаёт `logger.list`) — функция
 *   переворачивает их сама, чтобы вызывающему не пришлось помнить про это.
 */
export function buildLogReport(input: {
  entries: readonly LogEntry[]
  snapshot: HubSnapshot
  env: ExportEnvironment
  now?: number
  /**
   * Раскрытие подстановок в аргументах (`{{ALLOWED_DIRS_ARGS}}` и подобных).
   *
   * Живая проверка показала, зачем это нужно: без раскрытия в отчёте стоял сам шаблон, а
   * подозрение при разборе падений на Windows — как раз на настоящие пути (обратные слэши,
   * буква диска, пробелы). Функция передаётся снаружи, чтобы использовать боевую логику
   * подстановки, а не повторять её здесь второй раз.
   */
  resolveArgs?: (server: ServerSnapshot) => readonly string[]
}): string {
  const { snapshot, env } = input
  const now = input.now ?? Date.now()
  const lines: string[] = []

  const servers = snapshot.servers ?? []
  const connected = servers.filter((s) => s.status === "connected").length

  lines.push(`# Отчёт MCP-хаба — ${stamp(now)}`)
  lines.push("")
  lines.push(`ОС: ${env.platform} ${env.release} (${env.arch})`)
  lines.push(`Node: ${env.nodeVersion} | хаб: ${env.hubVersion}`)
  lines.push(`Серверов подключено: ${connected} из ${servers.length}`)
  if (typeof snapshot.totals?.memoryAvailableMb === "number") {
    lines.push(`ОЗУ доступно: ${snapshot.totals.memoryAvailableMb} МБ`)
  }
  lines.push("")

  lines.push("## Серверы")
  if (servers.length === 0) {
    lines.push("(ни один сервер не зарегистрирован)")
  }
  for (const s of servers) {
    const raw = s.args ?? []
    const resolved = input.resolveArgs?.(s) ?? raw
    lines.push(`- ${s.name} — ${s.status}, инструментов: ${s.toolCount}`)
    lines.push(`  запуск: ${[s.command, ...redactArgs(resolved)].join(" ")}`)
    // Исходную строку показываем только когда она отличается: видно и что запускается на
    // самом деле, и что было в конфиге, — не раздувая отчёт повтором для всех остальных.
    if (resolved.join("\u0000") !== raw.join("\u0000")) {
      lines.push(`  в конфиге: ${[s.command, ...redactArgs(raw)].join(" ")}`)
    }
    // Причина отказа — то, ради чего отчёт и нужен, поэтому она отдельной строкой и
    // НЕ обрезается: усечение первопричины сделало бы выгрузку бесполезной.
    if (s.lastError) lines.push(`  причина: ${redactSecrets(s.lastError)}`)
    if (s.autoRestarts) lines.push(`  автоперезапусков: ${s.autoRestarts}`)
  }
  lines.push("")

  const ordered = [...input.entries].reverse()
  lines.push(`## Журнал — записей: ${ordered.length}, порядок: от старых к новым`)
  if (ordered.length === 0) {
    lines.push("(журнал пуст)")
  }
  for (const e of ordered) {
    lines.push(`${stamp(e.timestamp)} ${LEVEL_LABEL[e.level]} ${e.server ?? "hub"}: ${redactSecrets(e.message)}`)
  }

  // Честная пометка о границе журнала: он живёт в памяти процесса, и после перезапуска
  // более старых записей не существует вовсе — иначе их отсутствие можно принять за
  // потерю при выгрузке.
  lines.push("")
  lines.push("Журнал хранится в памяти процесса (до 500 записей) и очищается при перезапуске хаба.")

  return lines.join("\n")
}
