/**
 * Токенизация и лёгкий стемминг для лексического поиска (уровень 1).
 * Без внешних библиотек: разбиение snake_case/kebab-case/пробелов +
 * обрезка простых английских окончаний. Русские слова оставляем как есть
 * (морфологию для них тянет уже семантический уровень 2 при промахе).
 */

/** Слова-паразиты, не несущие смысла для поиска тула. */
const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "to",
  "of",
  "for",
  "in",
  "on",
  "at",
  "by",
  "with",
  "and",
  "or",
  "is",
  "are",
  "be",
  "this",
  "that",
  "it",
  "as",
  "from",
  "into",
  "please",
  "me",
  "my",
  "current",
  "given",
])

/**
 * Очень лёгкий стеммер: снимает частые английские окончания, чтобы
 * «resizing»/«resized»/«resizes» сходились к «resize». Порядок правил важен
 * (сначала длинные суффиксы). Короткие основы (<=3) не трогаем.
 */
export function stem(word: string): string {
  let w = word
  if (w.length <= 3) return w
  // Кириллица: срезаем конечные гласные/й, пока основа длиннее 4 символов —
  // «страницы»/«страница» → «страниц», «изменения»/«изменений» → «изменен».
  if (/[а-яё]/.test(w)) {
    while (w.length > 4 && /[аеёиоуыэюяй]$/.test(w)) w = w.slice(0, -1)
    return w
  }
  if (w.endsWith("ing") && w.length > 5) {
    w = w.slice(0, -3)
    // resizing → resiz → resize (восстановление немой e эвристикой)
    if (w.length >= 3 && !/[aeiou]$/.test(w)) {
      // двойная согласная: running → runn → run
      if (w.length >= 2 && w[w.length - 1] === w[w.length - 2]) w = w.slice(0, -1)
    }
    return w
  }
  if (w.endsWith("edly")) return w.slice(0, -4)
  if (w.endsWith("ed") && w.length > 4) return w.slice(0, -2)
  if (w.endsWith("ly") && w.length > 4) return w.slice(0, -2)
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y"
  if (w.endsWith("es") && w.length > 4) return w.slice(0, -2)
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 3) return w.slice(0, -1)
  return w
}

/**
 * Разбивает строку на нормализованные токены: lowercase, разбиение по
 * snake_case/kebab/пробелам/пунктуации, отброс стоп-слов, стемминг.
 * Сохраняет и латиницу, и кириллицу, и цифры.
 */
export function tokenize(text: string, options: { stemming?: boolean } = {}): string[] {
  const stemming = options.stemming !== false
  const raw = text
    .toLowerCase()
    .split(/[^a-zа-яё0-9]+/i)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
  return stemming ? raw.map(stem) : raw
}

/**
 * Нормализует имя тула в токены: разбивает snake_case/kebab-case.
 * `take_screenshot` → ["take","screenshot"]; camelCase тоже режется.
 */
export function tokenizeName(name: string): string[] {
  const withSpaces = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
  return tokenize(withSpaces)
}
