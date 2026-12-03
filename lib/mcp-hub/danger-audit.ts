/**
 * Аудит опасных галочек для UI дашборда.
 *
 * НЕ политика блокировки: tool-safety.ts решает, что воркерам нельзя никогда,
 * а этот модуль лишь ПОДСВЕЧИВАЕТ владельцу хаба, какие из включённых им
 * галочек дают модели необратимые возможности. Включать их — законное право
 * владельца (см. комментарий в tool-safety.ts про «за пультом человек»),
 * поэтому здесь ничего не запрещается — только маркируется с объяснением.
 *
 * Классификация без разбора аргументов, по имени и описанию — как в
 * tool-safety.ts и по той же причине: список имён неполон по своей природе,
 * образец ловит незнакомое имя сразу.
 *
 * Модуль чистый (никаких node-импортов): используется и клиентом, и сервером.
 */

import type { HubSnapshot, ServerSnapshot } from "./types"

export interface DangerVerdict {
  /** Короткий лейбл категории для бейджа. */
  label: string
  /** Развёрнутое «почему опасно» — для тултипа и выпадающего списка. */
  reason: string
}

/** Исполнение произвольного кода/команд — высшая категория. */
const EXEC_RE =
  /(^|_)(exec|execute|eval|evaluate)(_|$)|shell|bash|terminal|spawn|subprocess|(^|_)fork(_|$)|run_(command|script|code|shell|exec)/i
const EXEC_DESC_RE =
  /execute (a |an )?(arbitrary )?(shell |bash |system )?command|run (arbitrary|shell|system) (code|command)|spawns? a (process|shell)/i

/** Необратимое удаление/перезапись файлов и данных. */
const DESTRUCTIVE_RE =
  /(^|_)(delete|remove|rm|rmdir|drop|truncate|destroy|wipe|purge)(_|$)/i
/** Запись/правка файлов — обратимо руками, но модель может испортить проект. */
const WRITE_RE = /(^|_)(write|create|edit|move|rename|copy|replace|patch|append)(_|$)|write_file|edit_file/i
/** Инструменты, меняющие состояние git/удалённых систем. */
const PUSH_RE = /(^|_)(push|force_push|reset_hard|publish|deploy)(_|$)/i

/**
 * Вердикт по одному инструменту. null = не опасен.
 * Порядок проверок = порядок серьёзности: exec ловится раньше write,
 * чтобы «write_and_execute» получил самую строгую причину.
 */
export function classifyToolDanger(
  toolName: string,
  description?: string,
): DangerVerdict | null {
  if (EXEC_RE.test(toolName) || (description && EXEC_DESC_RE.test(description))) {
    return {
      label: "исполнение кода",
      reason:
        "Исполняет произвольные команды/код на этой машине. Модель (или скомпрометированный внешний клиент хаба) получает полный доступ к системе в границах вашего пользователя: чтение любых доступных файлов, установка ПО, сеть. Проверка разрешённых директорий обходится — команда сама решает, куда писать.",
    }
  }
  if (DESTRUCTIVE_RE.test(toolName)) {
    return {
      label: "удаление данных",
      reason:
        "Необратимо удаляет файлы или данные. Ошибочный вызов модели (неверный путь, галлюцинация аргумента) уничтожает данные без корзины и без подтверждения — откат возможен только из ваших бэкапов.",
    }
  }
  if (PUSH_RE.test(toolName)) {
    return {
      label: "внешние изменения",
      reason:
        "Меняет состояние внешних систем (git push, деплой, публикация). Последствия выходят за пределы этой машины и видимы другим людям; отмена может быть невозможна (force-push поверх чужой работы).",
    }
  }
  if (WRITE_RE.test(toolName)) {
    return {
      label: "запись файлов",
      reason:
        "Пишет и правит файлы. В границах разрешённых директорий, но без подтверждения на каждый вызов: серия ошибочных правок может испортить проект. Держите включённым только под задачи, где запись действительно нужна.",
    }
  }
  return null
}

/** Одна включённая опасная позиция для списка в шапке. */
export interface DangerItem {
  /** Уникальный ключ позиции. */
  key: string
  /** Тип: инструмент сервера или глобальный тумблер настроек. */
  kind: "tool" | "setting"
  /** Имя сервера (для kind=tool). */
  server?: string
  /** Отображаемое имя (имя инструмента или название настройки). */
  name: string
  label: string
  reason: string
  /** Где выключается — подпись для меню («SYSTEM», «Настройки»). */
  location: string
}

/**
 * Полный аудит снапшота: все ВКЛЮЧЁННЫЕ опасные позиции.
 * Выключенные не считаются — задача индикатора показать текущую
 * поверхность атаки, а не всё потенциально возможное.
 */
export function auditDangers(snapshot: Pick<
  HubSnapshot,
  "bashEnabled" | "dirsEnforced" | "originsEnforced"
> & { servers: Array<Pick<ServerSnapshot, "name" | "enabled" | "tools">> }): DangerItem[] {
  const items: DangerItem[] = []

  for (const server of snapshot.servers) {
    if (!server.enabled) continue
    for (const tool of server.tools) {
      if (!tool.enabled) continue
      const verdict = classifyToolDanger(tool.name, tool.effectiveDescription)
      if (verdict) {
        items.push({
          key: `tool:${server.name}:${tool.name}`,
          kind: "tool",
          server: server.name,
          name: tool.name,
          label: verdict.label,
          reason: verdict.reason,
          location: server.name.toUpperCase(),
        })
      }
    }
  }

  if (snapshot.bashEnabled) {
    items.push({
      key: "setting:bashEnabled",
      kind: "setting",
      name: "run_command (доступ к консоли)",
      label: "исполнение кода",
      reason:
        "Встроенный run_command выполняет любые команды в оболочке этой машины. Это самый широкий канал: он покрывает возможности всех остальных инструментов сразу и обходит проверку путей.",
      location: "Настройки → Доступ к консоли",
    })
  }
  if (!snapshot.dirsEnforced) {
    items.push({
      key: "setting:dirsEnforced",
      kind: "setting",
      name: "Разрешённые директории отключены",
      label: "весь диск",
      reason:
        "Список разрешённых директорий не применяется: файловые инструменты и браузеры видят все диски целиком, включая документы, ключи и профили других проектов.",
      location: "Настройки → Разрешённые директории",
    })
  }
  if (!snapshot.originsEnforced) {
    items.push({
      key: "setting:originsEnforced",
      kind: "setting",
      name: "Разрешённые сайты отключены",
      label: "любые сайты",
      reason:
        "Фильтр сайтов не применяется: браузерные и сетевые инструменты могут открыть любой адрес — включая передачу прочитанных данных на внешний сервер (эксфильтрация при prompt-инъекции).",
      location: "Настройки → Разрешённые сайты",
    })
  }

  return items
}
