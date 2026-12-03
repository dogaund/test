/*
 * setup-guards.mjs — включает машинные барьеры против порчи кириллицы.
 *
 * ЗАЧЕМ ЭТОТ СКРИПТ СУЩЕСТВУЕТ.
 * Барьер в .git/hooks НЕ переносится вместе с репозиторием: каталог .git не
 * коммитится, а `git config core.hooksPath` — локальная настройка. Значит в
 * новой сессии или свежем клоне защита была бы выключена именно тогда, когда
 * она нужнее всего — на первой же правке.
 *
 * Поэтому сам хук лежит в .githooks (коммитится вместе с кодом), а этот скрипт
 * возвращает на него core.hooksPath и право на исполнение. Скрипт вызывается
 * из pnpm guard, из pnpm build и из самого хука, то есть защита само-
 * восстанавливается при любом обычном действии, без ручного шага.
 *
 * ЖИВОЙ ПОВОД. Правка строк 45-49 в STATUS.md через Edit внесла U+FFFD в
 * строку 302, которой правка не касалась. Радиус поражения не связан с
 * изменяемым фрагментом, поэтому «правка маленькая, ничего не случится» —
 * всегда неверная интуиция, и полагаться на дисциплину нельзя.
 *
 * Запуск: node scripts/setup-guards.mjs [--quiet] [--strict-git]
 *
 * ARCH5 §3.4 п.5: распаковка релизного ZIP — НЕ git-репозиторий. Отсутствие
 * .git (или git) больше не роняет `pnpm guard`: выводится предупреждение,
 * хук не ставится. Для CI, где репозиторий обязателен, — флаг --strict-git
 * (или MCP_HUB_STRICT_GIT=1): тогда отсутствие репозитория — ошибка.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'

const quiet = process.argv.includes('--quiet')
const strictGit = process.argv.includes('--strict-git') || process.env.MCP_HUB_STRICT_GIT === '1'
const log = (s) => {
  if (!quiet) console.log(s)
}
// В тихом режиме (postinstall / build) скрипт работает как best-effort и
// НИКОГДА не роняет установку или сборку: git-хук — это dev-защита, которой
// нет смысла без git-репозитория (например, при установке из ZIP-архива).
// Строгий режим (`pnpm guard`, без --quiet) по-прежнему завершается с кодом 1.
const warn = (s) => {
  if (quiet) log(s)
  else console.error(s)
}

const HOOKS_DIR = '.githooks'
const HOOK = `${HOOKS_DIR}/pre-commit`

const git = (args) =>
  execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

let failed = false

// Есть ли вообще git-репозиторий (распакованный ZIP — нет).
const insideGitRepo = (() => {
  try {
    return git(['rev-parse', '--is-inside-work-tree']) === 'true'
  } catch {
    return false
  }
})()

// 1. Хук должен существовать. Если его снесли — честно сообщаем, а не молчим:
//    молчаливое отсутствие барьера хуже, чем его отсутствие с предупреждением.
if (!fs.existsSync(HOOK)) {
  warn(`НЕТ ФАЙЛА ${HOOK} — барьер перед коммитом выключен.`)
  failed = true
} else {
  // 2. Право на исполнение. Без него git молча пропускает хук.
  try {
    fs.chmodSync(HOOK, 0o755)
    // ARCH7: PR-ворота (гарды + bench:economy --offline) перед push.
    if (fs.existsSync(`${HOOKS_DIR}/pre-push`)) fs.chmodSync(`${HOOKS_DIR}/pre-push`, 0o755)
  } catch {
    // ФС без POSIX-прав (Windows/ZIP) — хук всё равно не активируется без git.
  }

  // 3. core.hooksPath. Главная причина, по которой барьер «пропадает»
  //    в новой сессии. Вне git-репозитория (релизная распаковка ZIP)
  //    ставить хук некуда: предупреждение без провала (кроме --strict-git).
  if (!insideGitRepo) {
    const text = 'git-репозиторий не найден (распаковка из ZIP?) — pre-commit хук не установлен; сторож кодировки работает.'
    if (strictGit) {
      warn(`${text} Режим --strict-git: это ошибка.`)
      failed = true
    } else if (!quiet) {
      console.warn(`ПРЕДУПРЕЖДЕНИЕ: ${text}`)
    }
  } else {
    try {
      const current = (() => {
        try {
          return git(['config', '--get', 'core.hooksPath'])
        } catch {
          return ''
        }
      })()

      if (current !== HOOKS_DIR) {
        git(['config', 'core.hooksPath', HOOKS_DIR])
        log(`core.hooksPath: "${current || 'не задан'}" -> "${HOOKS_DIR}"`)
      } else {
        log(`core.hooksPath уже "${HOOKS_DIR}"`)
      }
    } catch {
      warn('не удалось задать core.hooksPath (это git-репозиторий?)')
      failed = true
    }
  }
}

// 4. Базовая линия сторожа обязана быть на месте: без неё test-encoding.mjs
//    падает с exit=1 на любом запуске и барьер превращается в помеху.
if (!fs.existsSync('reports/encoding-baseline.json')) {
  warn(
    'нет reports/encoding-baseline.json — выполните:\n' +
      '  node scripts/test-encoding.mjs --update-baseline',
  )
  failed = true
}

// В тихом режиме проблемы — это лишь предупреждения: не мешаем install/build.
if (failed && !quiet) process.exit(1)
log(insideGitRepo ? 'барьеры включены: pre-commit + сторож кодировки' : 'барьер включён: сторож кодировки (pre-commit — только в git-репозитории)')
