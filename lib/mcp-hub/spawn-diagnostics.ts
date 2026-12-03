/**
 * Расшифровка ошибок запуска дочернего процесса для журнала (Д65).
 *
 * Зачем отдельный модуль. Проверить работу хаба на Windows отсюда нельзя, поэтому
 * единственный канал диагностики для пользователя — журнал ошибок. А сообщения Node
 * для части кодов ошибок непригодны для диагностики: при EINVAL (характерный для
 * Windows отказ запустить .cmd/.bat без shell) Node бросает `ErrnoException(err,
 * "spawn")`, то есть текст выходит ровно «spawn EINVAL» — БЕЗ имени команды и без
 * аргументов. В журнале это выглядело бы как «Не удалось подключиться к MCP: spawn
 * EINVAL», по такой записи нельзя понять ни какая команда упала, ни что делать.
 *
 * Дополнение Д59 (хвост stderr) здесь не спасает: при ошибке самого spawn процесс не
 * стартовал вообще, stderr пуст, и обогащать сообщение нечем.
 *
 * Функция чистая и не зависит от платформы — это позволяет проверить тестом поведение
 * для Windows-кодов ошибок с Linux-агента, где такая ветка иначе не исполняется.
 */

/** Что именно пытались запустить. */
export interface SpawnTarget {
  command: string
  args?: string[]
}

/**
 * Коды ошибок запуска и подсказка, что с ними делать.
 *
 * Формулировки — про причину и действие, а не пересказ кода: запись в журнале нужна
 * для того, чтобы понять поломку без чтения исходников хаба.
 */
const HINTS: Record<string, string> = {
  // Ради этого кода и написан модуль: главный симптом Windows-несовместимости.
  EINVAL:
    "Windows отказался запускать команду напрямую. Обычно это .cmd/.bat-обёртка " +
    "(npx, uvx, cloudflared из npm), которую Node не запускает без shell. Запуск должен " +
    "идти через cross-spawn — проверьте, что обёртка не потерялась при правках.",
  ENOENT: "Команда не найдена в PATH. Установите её или укажите полный путь к исполняемому файлу.",
  EACCES: "Нет права на выполнение файла. Проверьте права доступа к исполняемому файлу.",
  EPERM: "Операция запрещена. Возможно, вмешивается антивирус или политика запуска процессов.",
  EMFILE: "Исчерпан лимит открытых файловых дескрипторов — слишком много запущенных серверов.",
  ENFILE: "Исчерпан системный лимит открытых файлов.",
  E2BIG: "Слишком длинный список аргументов. На Windows ограничение командной строки жёстче.",
  ENOEXEC: "Файл не является исполняемым для этой платформы (например, бинарь собран под другую ОС).",
}

/** Код ошибки запуска, если это она. */
function extractErrnoCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === "string" && code in HINTS) return code
  // Резервный путь: код может остаться только в тексте. Ограничиваем разбор
  // сообщениями про spawn, иначе «EINVAL» из чужого текста был бы принят за код.
  const message = err instanceof Error ? err.message : String(err ?? "")
  if (!/\bspawn\b/i.test(message)) return null
  const found = Object.keys(HINTS).find((c) => new RegExp(`\\b${c}\\b`).test(message))
  return found ?? null
}

/**
 * Строки stderr, которые НЕ являются причиной падения (Д66).
 *
 * Проверено на живом отказе: `npx -y zenith-mcp` печатает в stderr ровно два
 * предупреждения npm об устаревших зависимостях и молча выходит с кодом 1. Приём Д59
 * брал ПОСЛЕДНЮЮ строку stderr и выдавал в журнал «Old versions of glob are not
 * supported…» — то есть уводил к несуществующей проблеме вместо настоящей причины:
 * установка пакета падала на сборке нативного модуля tree-sitter-kotlin, у которого
 * нет готовых бинарей, а компилятора (make) в среде не оказалось.
 */
const NOISE_LINE =
  /^\s*(?:npm\s+(?:warn|notice|http|info|verbose|silly|timing)\b|yarn\s+warning\b|\(node:\d+\)\s*\[?(?:Deprecation|Experimental)Warning|warning:\s|added \d+ packages|found \d+ vulnerabilit)/i

/** Признаки отказа, для которых регистр не важен. */
const SIGNAL_LINE =
  /(?:err!|error\b|fatal|exception|traceback|cannot find|not found|no such file|permission denied|denied|unsupported|failed|refus|glibc|version `|missing)/i

/**
 * Код errno (ENOENT, EACCES, EINVAL…) — ТОЛЬКО верхний регистр, без флага `i`.
 *
 * Тест поймал здесь настоящую ошибку: сначала шаблон стоял внутри SIGNAL_LINE вместе с
 * флагом `i`, и `E[A-Z]{3,}` совпадал с обычным словом «exiting» — признаком ошибки
 * становилась любая строка вида «ex…», из-за чего осмысленная причина проигрывала
 * бессмысленному хвосту. Разделение по регистру это устраняет.
 */
const ERRNO_CODE = /\bE[A-Z]{3,}\b/

/** Максимум символов строки stderr в записи журнала. */
const STDERR_LINE_MAX = 300

/**
 * Выбирает из хвоста stderr строку, которая действительно объясняет отказ.
 *
 * Возвращает null, если stderr пуст ИЛИ состоит только из шума: вызывающий код тогда
 * не станет выдавать за причину предупреждение сборщика пакетов.
 */
export function pickStderrCause(tail: string): string | null {
  const lines = tail
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !NOISE_LINE.test(l))
  if (lines.length === 0) return null
  // Ищем с конца: у многострочных трассировок причина ближе к концу, но при этом
  // строка-сигнал важнее просто последней строки.
  const signal = [...lines].reverse().find((l) => SIGNAL_LINE.test(l) || ERRNO_CODE.test(l))
  const chosen = signal ?? lines[lines.length - 1]
  return chosen.length > STDERR_LINE_MAX ? `${chosen.slice(0, STDERR_LINE_MAX)}…` : chosen
}

/**
 * Разбор повторяющихся классов отказов, встреченных на живых серверах (Д66).
 *
 * Сама строка stderr бывает верной, но непонятной: «version `GLIBC_2.35' not found»
 * не говорит, что делать. Оба случая ниже — реальные: codemod поставляет бинарь под
 * glibc ≥ 2.35 (в среде 2.34, musl-сборки у пакета нет), zenith-mcp требовал
 * компиляции нативного модуля, которой нечем выполнить, а chrome-devtools и playwright
 * подключаются, но падают на каждом вызове — браузера в системе нет.
 */
export function explainKnownCause(cause: string): string | null {
  const glibc = /version `GLIBC_([0-9.]+)' not found/.exec(cause)
  if (glibc) {
    return (
      `бинарь пакета собран под glibc ≥ ${glibc[1]}, а в этой системе она старее. ` +
      "Это несовместимость среды, а не настроек: нужен образ с новее glibc либо musl/иная сборка пакета."
    )
  }
  // Проверено на chrome-devtools: сервер подключался и объявлял 29 инструментов, но
  // ЛЮБОЙ вызов падал — Chrome в системе нет. Статус «connected» тут обманчив, поэтому
  // причина обязана быть в журнале с указанием, что это отсутствие браузера, а не сбой.
  // Формулировки у разных серверов РАЗНЫЕ, и это выяснилось только на живой проверке:
  // chrome-devtools пишет «Could not find Google Chrome executable», а playwright —
  // «Chromium distribution 'chrome' is not found at /opt/google/chrome/chrome». Первый
  // шаблон второй случай не покрывал, и к ошибке playwright пояснение не добавлялось.
  if (
    /could not find (?:google )?chrome|chrome(?:ium)? executable|chromium distribution|browser was not found|executable doesn't exist|playwright install/i.test(
      cause,
    )
  ) {
    return (
      "сервер подключён, но браузера в системе нет — инструменты будут падать до установки Chrome. " +
      "Учтите: одного бинаря мало, ему нужны системные библиотеки (libnss3, libatk, libdbus и другие)."
    )
  }
  if (/not found:\s*make\b|gyp ERR!.*\bmake\b|command not found.*\b(make|g\+\+|gcc)\b/i.test(cause)) {
    return (
      "пакету нужна компиляция нативного модуля, но компилятора (make/g++) в системе нет. " +
      "Обходной путь: запуск с `--ignore-scripts`, если нативная часть не обязательна для старта."
    )
  }
  return null
}

/**
 * Подсказка для случая, когда процесс умер, не сказав ничего внятного (Д66).
 *
 * Именно так выглядит провал установки через npx: настоящая ошибка уходит в
 * собственный лог npm (~/.npm/_logs), а нам достаётся пустой stderr и код выхода.
 */
export function describeSilentExit(hadNoisyStderr: boolean): string {
  const where = hadNoisyStderr
    ? "stderr содержит только предупреждения менеджера пакетов, без причины"
    : "stderr пуст"
  return (
    `процесс завершился, не сообщив причины (${where}). ` +
    "Чаще всего это провал установки пакета: полный вывод пишется в ~/.npm/_logs. " +
    "Проверьте вручную командой из конфига — например, `npx -y <пакет>`."
  )
}

/**
 * Дополняет сообщение об ошибке тем, что Node не сообщает сам: командой, аргументами
 * и подсказкой по коду ошибки.
 *
 * Возвращает исходный текст без изменений, если ошибка не про запуск процесса — чтобы
 * не искажать сообщения о проблемах уже запущенного сервера (протокол, таймаут).
 */
export function describeSpawnFailure(err: unknown, target: SpawnTarget | null): string | null {
  const code = extractErrnoCode(err)
  if (!code) return null
  const parts: string[] = []
  if (target) {
    // Аргументы обрезаем: у filesystem-сервера их десятки (список разрешённых
    // каталогов), и полный перечень превратил бы запись журнала в нечитаемую простыню.
    const args = target.args ?? []
    const shown = args.slice(0, 4).join(" ")
    const rest = args.length > 4 ? ` … (+${args.length - 4} арг.)` : ""
    parts.push(`команда: ${target.command}${shown ? ` ${shown}` : ""}${rest}`)
  }
  parts.push(HINTS[code])
  return parts.join(" | ")
}

/**
 * ARCH7 §2.5 (этап 7.5; перенесено из McpHubManager.connectServer): причина
 * отказа подключения stdio-сервера одной строкой для state.lastError и журнала.
 */
export function describeStdioFailure(err: unknown, stderrTail: string, spawnTarget: SpawnTarget | null): string {
  const base = err instanceof Error ? err.message : String(err)
  // Д59: причина падения — в stderr дочернего процесса, а не в message от SDK
  // («Connection closed» одинаково для сломанного пакета, отсутствующего бинаря
  // и нехватки прав).
  // Д66: но брать именно ПОСЛЕДНЮЮ строку нельзя. На живом отказе zenith-mcp в
  // stderr попали только два предупреждения npm об устаревших зависимостях, и хаб
  // выдавал в журнал «Old versions of glob are not supported…» — уводя к
  // несуществующей проблеме вместо настоящей (нативный модуль не собирается).
  // Поэтому шум отбрасывается, а среди осмысленных строк предпочитается та, что
  // похожа на ошибку.
  const cause = pickStderrCause(stderrTail)
  // Д65: при ошибке САМОГО запуска процесс не стартовал, stderr пуст, и приём Д59
  // не даёт ничего. Тогда единственный источник смысла — код errno: подставляем
  // команду (Node её при EINVAL не пишет) и подсказку, что делать.
  const spawnHint = describeSpawnFailure(err, spawnTarget)
  const knownCause = cause ? explainKnownCause(cause) : null
  const message = spawnHint
    ? `${base} | ${spawnHint}`
    : cause
      ? // Д66: к самой строке добавляем разбор, если класс отказа узнаваем
        // (несовместимая glibc, нечем скомпилировать нативный модуль): строка
        // верна, но не говорит, что делать.
        `${base} | stderr: ${cause}${knownCause ? ` | ${knownCause}` : ""}`
      : // Д66: причины нет вообще. Молчаливый выход — это почти всегда провал
        // установки пакета, и знать, КУДА смотреть, важнее, чем видеть «Connection
        // closed». Отличаем пустой stderr от забитого шумом: это разные ситуации.
        `${base} | ${describeSilentExit(stderrTail.trim().length > 0)}`
  return message
}
