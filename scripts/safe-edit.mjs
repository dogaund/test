/*
 * safe-edit.mjs — побайтово точная правка файлов с кириллицей.
 *
 * ЗАЧЕМ ЭТОТ СКРИПТ СУЩЕСТВУЕТ.
 * Штатный инструмент правки (Edit) передаёт содержимое файла порциями и РВЁТ
 * многобайтовый символ UTF-8 на границе порции (~8 КБ). Оторванные половинки
 * превращаются в U+FFFD (\uFFFD). Порча возникает НЕ в месте правки, а в
 * произвольном месте файла — там, где граница порции попала внутрь русской буквы.
 * Поэтому её не видно ни в диффе правки, ни в логах, ни в тестах кода.
 *
 * ЗАМЕР, ДОКАЗАВШИЙ ПРИЧИНУ (файл 53 КБ, 400 строк кириллицы, правка одной
 * последней строки — то есть заведомо далеко от мест порчи):
 *   вариант А  Edit, автофикс ВКЛ   → 10 порч на строках 120, 122, 182, 304, 364
 *   вариант Б  Edit, автофикс ВЫКЛ  → та же порча          ⇒ автофикс НЕ виноват
 *   вариант В  этот скрипт          → 0 порч               ⇒ побайтовая запись цела
 *   вариант Г  Write, файл 16 КБ    → 0 порч               ⇒ Write НЕ виноват
 * Байтовые смещения порчи (16027, 16251, 24379, 40645) ложатся у кратных ~8 КБ —
 * это границы порций передачи.
 *
 * ВЫВОД И ПРАВИЛО.
 *   • Существующий файл >8 КБ с не-ASCII правим ТОЛЬКО этим скриптом.
 *   • Создать/перезаписать файл целиком инструментом Write — безопасно.
 *   • Инструментом Edit такие файлы не трогаем вовсе.
 *
 * ЗАПУСК. Строки берём из файлов либо из пакета правок, чтобы их не рвал шелл.
 *   Одна правка:
 *     node scripts/safe-edit.mjs <файл> --old-file <старое> --new-file <новое>
 *   Одна правка строкой (годится для коротких ASCII-замен):
 *     node scripts/safe-edit.mjs <файл> --old '<текст>' --new '<текст>'
 *   ПАКЕТ ПРАВОК (предпочтительно — один вызов на любое число замен):
 *     node scripts/safe-edit.mjs --batch <patch.json>
 *   где patch.json:
 *     [ { "file": "lib/a.ts", "old": "было", "new": "стало" },
 *       { "file": "lib/b.ts", "old": "…", "new": "…", "all": true } ]
 * Флаги: --all заменить все вхождения, --dry показать без записи.
 */

import fs from 'node:fs'

const argv = process.argv.slice(2)

function arg(name) {
  const i = argv.indexOf(name)
  return i === -1 ? undefined : argv[i + 1]
}

const dry = argv.includes('--dry')

/**
 * Применяет одну замену к одному файлу. Возвращает true при успехе.
 *
 * Здесь же собраны все сторожа: каждый из них ловил настоящий дефект, поэтому
 * ни один не является украшением.
 */
function applyEdit({ file, needle, replacement, all }) {
  if (!fs.existsSync(file)) {
    console.error(`ОТКАЗ: файла нет — ${file}`)
    return false
  }

  const before = fs.readFileSync(file, 'utf8')

  // Порча, которая УЖЕ была в файле до нас: чтобы не выдать её за свою.
  const ffdBefore = (before.match(/\uFFFD/g) || []).length

  const parts = before.split(needle)
  const hits = parts.length - 1

  if (hits === 0) {
    console.error(`ОТКАЗ: не найдено в ${file}. Проверьте отступы и точность строки.`)
    return false
  }
  if (hits > 1 && !all) {
    console.error(`ОТКАЗ: ${hits} вхождений в ${file} — уточните строку или добавьте all/--all`)
    return false
  }

  /*
   * ВАЖНО: замена ТОЛЬКО через split/join.
   * `String.replace(needle, replacement)` толкует в строке замены служебные
   * последовательности: `$&` (само совпадение), `` $` `` (весь текст ДО совпадения),
   * `$'` (весь текст ПОСЛЕ). Дефект найден на живом примере: текст содержал
   * «символ `$` неоднозначен», то есть последовательность `` $` ``, и STATUS.md
   * РАЗДУЛСЯ 61 КБ → 147 КБ (куски документа вставились трижды). split/join
   * подставляет строку буквально и от этого свободен.
   */
  const after = parts.join(replacement)
  const ffdAfter = (after.match(/\uFFFD/g) || []).length

  /*
   * СТРАЖ АРИФМЕТИКИ. Длина результата предсказуема точно:
   * было − (вхождений × длина искомого) + (вхождений × длина замены).
   * Расхождение = замена подставилась не буквально (как и вышло с `` $` ``).
   */
  const expected = before.length - hits * needle.length + hits * replacement.length
  if (after.length !== expected) {
    console.error(
      `ОТКАЗ: ${file} длина ${after.length} вместо ожидаемых ${expected} ` +
        `(разница ${after.length - expected}) — замена подставилась НЕ буквально, запись отменена`,
    )
    return false
  }

  if (ffdAfter > ffdBefore) {
    console.error(`ОТКАЗ: ${file} замена добавила ${ffdAfter - ffdBefore} U+FFFD — испорчен вход`)
    return false
  }

  console.log(
    `${file}: вхождений ${hits}, байт ${Buffer.byteLength(before)} → ${Buffer.byteLength(after)}, U+FFFD ${ffdBefore}→${ffdAfter}`,
  )

  if (dry) {
    console.log('  --dry: файл не изменён')
    return true
  }

  fs.writeFileSync(file, after)

  // Читаем обратно с диска: доказываем, что записалось ровно то, что хотели.
  const reread = fs.readFileSync(file, 'utf8')
  if (reread !== after) {
    console.error(`ТРЕВОГА: ${file} прочитанное с диска не совпало с записанным`)
    return false
  }
  if ((reread.match(/\uFFFD/g) || []).length !== ffdAfter) {
    console.error(`ТРЕВОГА: ${file} на диске иное число U+FFFD, чем ожидалось`)
    return false
  }
  return true
}

/*
 * ПАКЕТНЫЙ РЕЖИМ добавлен ради того, чтобы этим скриптом реально пользовались.
 * Прежний вид требовал на КАЖДУЮ правку готовить два вспомогательных файла со
 * старым и новым текстом. Это трение и было причиной, по которой в спешке
 * бралcя штатный Edit — и русский текст снова портился. Один вызов на любое
 * число замен снимает соблазн.
 */
const batchFile = arg('--batch')
if (batchFile) {
  let plan
  try {
    plan = JSON.parse(fs.readFileSync(batchFile, 'utf8'))
  } catch (e) {
    console.error(`ОТКАЗ: не разобрать пакет ${batchFile}: ${e.message}`)
    process.exit(1)
  }
  if (!Array.isArray(plan) || plan.length === 0) {
    console.error('ОТКАЗ: пакет должен быть непустым массивом правок')
    process.exit(1)
  }

  /*
   * СНАЧАЛА ПРОВЕРЯЕМ ВСЁ, ПОТОМ ПИШЕМ. Иначе при отказе на пятой правке первые
   * четыре уже легли на диск, и файлы остаются в полуприменённом виде — худшее
   * из состояний, потому что выглядит как успех.
   */
  let ok = true
  for (const [i, e] of plan.entries()) {
    if (!e || typeof e.file !== 'string' || typeof e.old !== 'string' || typeof e.new !== 'string') {
      console.error(`ОТКАЗ: правка №${i + 1} должна содержать строки file, old, new`)
      ok = false
      continue
    }
    const before = fs.existsSync(e.file) ? fs.readFileSync(e.file, 'utf8') : null
    if (before === null) {
      console.error(`ОТКАЗ: правка №${i + 1}: файла нет — ${e.file}`)
      ok = false
      continue
    }
    const hits = before.split(e.old).length - 1
    if (hits === 0) {
      console.error(`ОТКАЗ: правка №${i + 1}: не найдено в ${e.file}`)
      ok = false
    } else if (hits > 1 && !e.all) {
      console.error(`ОТКАЗ: правка №${i + 1}: ${hits} вхождений в ${e.file} — добавьте "all": true`)
      ok = false
    }
  }
  if (!ok) {
    console.error('НИ ОДНА ПРАВКА НЕ ПРИМЕНЕНА: сначала исправьте пакет')
    process.exit(1)
  }

  let done = 0
  for (const e of plan) {
    if (!applyEdit({ file: e.file, needle: e.old, replacement: e.new, all: !!e.all })) process.exit(1)
    done++
  }
  console.log(`ГОДНО: применено правок ${done}, записано побайтово точно, новой порчи нет`)
  process.exit(0)
}

const file = argv[0]
if (!file || file.startsWith('--')) {
  console.error('нужен путь к файлу либо --batch <patch.json>')
  process.exit(1)
}

const oldFile = arg('--old-file')
const newFile = arg('--new-file')
const oldRaw = oldFile ? fs.readFileSync(oldFile, 'utf8') : arg('--old')
const newRaw = newFile ? fs.readFileSync(newFile, 'utf8') : arg('--new')

if (oldRaw === undefined || newRaw === undefined) {
  console.error('нужны --old/--new, либо --old-file/--new-file, либо --batch')
  process.exit(1)
}

// Файлы-источники часто имеют лишний перевод строки в конце — он не часть замены.
const needle = oldFile ? oldRaw.replace(/\n$/, '') : oldRaw
const replacement = newFile ? newRaw.replace(/\n$/, '') : newRaw

if (!applyEdit({ file, needle, replacement, all: argv.includes('--all') })) process.exit(1)
console.log('ГОДНО: записано побайтово точно, новой порчи нет')
