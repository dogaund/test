/**
 * Куратируемый словарь доменных синонимов для расширения поисковых запросов
 * (уровень 1 каскада, BM25). Лежит отдельным модулем, чтобы пополнять его
 * без правки логики поиска.
 *
 * Формат: группы взаимозаменяемых терминов. Каждый термин группы при
 * встрече в запросе расширяется остальными терминами группы (с пониженным
 * весом — оригинальные слова запроса всегда важнее синонимов).
 *
 * Включает русские мосты (снимок → screenshot), чтобы русскоязычные запросы
 * находили англоязычные тулы уже на лексическом уровне.
 */

import { stem } from "./tokenize"

export type SynonymGroup = string[]

const BUILTIN_SYNONYMS: SynonymGroup[] = [
  // Браузер / UI-взаимодействие
  ["click", "tap", "press", "нажать", "кликнуть"],
  ["screenshot", "capture", "snap", "снимок", "скриншот"],
  ["snapshot", "screenshot", "page state", "снапшот"],
  ["resize", "smaller", "bigger", "dimensions", "размер"],
  ["navigate", "open", "goto", "visit", "открыть", "перейти"],
  ["scroll", "прокрутить"],
  ["hover", "mouseover", "наведение"],
  ["type", "input", "fill", "enter text", "ввести"],
  ["drag", "drop", "перетащить"],
  ["dialog", "modal", "popup", "alert", "диалог"],
  ["console", "logs", "output", "консоль", "логи"],
  ["network", "requests", "http", "xhr", "сеть", "запросы"],
  ["emulate", "simulate", "throttle", "эмуляция"],
  ["performance", "trace", "profiling", "производительность"],
  ["window", "page", "tab", "browser", "страница", "вкладка", "окно"],

  // Файловая система
  ["read", "view", "show", "open", "cat", "прочитать", "показать"],
  ["write", "save", "create", "записать", "создать", "сохранить"],
  ["edit", "modify", "change", "update", "patch", "изменить", "править"],
  ["delete", "remove", "erase", "удалить"],
  ["move", "rename", "relocate", "переместить", "переименовать"],
  ["copy", "duplicate", "скопировать"],
  ["file", "document", "файл"],
  ["directory", "folder", "dir", "папка", "директория", "каталог"],
  ["list", "ls", "enumerate", "список"],
  ["search", "find", "grep", "locate", "lookup", "поиск", "найти", "искать"],
  ["fetch", "download", "get", "retrieve", "pull", "скачать", "получить"],
  ["upload", "push", "send", "загрузить", "отправить"],
  ["path", "location", "путь"],
  ["tree", "structure", "hierarchy", "дерево", "структура"],
  ["metadata", "info", "details", "stats", "инфо", "метаданные"],

  // Git
  ["commit", "коммит", "зафиксировать"],
  ["diff", "changes", "delta", "изменения", "дифф"],
  ["branch", "ветка"],
  ["history", "log", "история", "лог"],
  ["status", "state", "статус", "состояние"],
  ["revert", "reset", "undo", "откатить"],
  ["stage", "add", "index"],

  // Код / символы / документация
  ["symbol", "function", "class", "method", "definition", "символ", "функция", "класс"],
  ["reference", "usage", "caller", "ссылки", "использования"],
  ["refactor", "transform", "codemod", "рефакторинг"],
  ["docs", "documentation", "manual", "reference", "документация", "доки"],
  ["library", "package", "dependency", "framework", "библиотека", "пакет"],
  ["graph", "architecture", "overview", "граф", "архитектура"],
  ["memory", "knowledge", "index", "память", "знания"],
  ["execute", "run", "eval", "script", "выполнить", "запустить"],
]

/** term (уже нормализованный lowercase) → множество синонимов из его групп. */
export type SynonymMap = Map<string, Set<string>>

/**
 * Собирает term → synonyms map из встроенных групп + пользовательских
 * (из config.search.synonyms). Многословные термины («page state»)
 * индексируются и целиком, и по словам-донорам расширения не являются —
 * многословный ключ срабатывает только при точном вхождении в запрос.
 */
export function buildSynonymMap(extraGroups: SynonymGroup[] = []): SynonymMap {
  const map: SynonymMap = new Map()
  for (const group of [...BUILTIN_SYNONYMS, ...extraGroups]) {
    // Стеммим каждое слово термина тем же стеммером, что и токены запроса,
    // иначе «нажми» (→ «нажм») не совпадёт с ключом «нажать».
    const normalized = group
      .map((t) =>
        t
          .toLowerCase()
          .trim()
          .split(/\s+/)
          .map(stem)
          .join(" "),
      )
      .filter(Boolean)
    for (const term of normalized) {
      let set = map.get(term)
      if (!set) {
        set = new Set()
        map.set(term, set)
      }
      for (const other of normalized) {
        if (other !== term) set.add(other)
      }
    }
  }
  return map
}

export interface ExpandedTerm {
  term: string
  /** 1.0 — слово из запроса, <1 — добавлено словарём синонимов. */
  weight: number
}

/** Вес синонимического расширения относительно оригинального слова запроса. */
const SYNONYM_WEIGHT = 0.7

/**
 * Расширяет токены запроса синонимами. Многословные синонимы разбиваются
 * на слова (BM25-индекс однословный). Дубликаты схлопываются с максимальным
 * весом.
 */
export function expandTerms(terms: string[], synonyms: SynonymMap): ExpandedTerm[] {
  const out = new Map<string, number>()
  for (const term of terms) {
    out.set(term, 1.0)
  }
  for (const term of terms) {
    const related = synonyms.get(term)
    if (!related) continue
    for (const syn of related) {
      for (const word of syn.split(/\s+/)) {
        if (!word) continue
        const existing = out.get(word) ?? 0
        if (SYNONYM_WEIGHT > existing) out.set(word, SYNONYM_WEIGHT)
      }
    }
  }
  return [...out.entries()].map(([term, weight]) => ({ term, weight }))
}
