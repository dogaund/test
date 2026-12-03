/**
 * Извлечение CSS-структуры: внешние .css, блоки <style> и внутритеговые
 * style="..." — на базе postcss.parse с точными координатами строк/колонок.
 *
 * Извлекаются:
 *  - css_rule: селекторы с разбивкой на атомарные цели (#id, .class, [data-*],
 *    кастомные теги), start_line..end_line, body_sha256, свойства и !important;
 *  - css_var_decl: объявления Custom Properties (особенно :root/[data-theme]);
 *  - css_keyframes / @import / @layer;
 *  - анализ inline style="...": переопределяемые свойства, локальные --var
 *    (DEFINES_CSS_VAR), чтения var(--x) (USES_CSS_VAR), !important-флаги —
 *    исходные данные для детектора INLINE_OVERRIDES_CSS.
 *
 * Защитная обёртка: при незакрытой фигурной скобке (файл в момент правки)
 * postcss получает усечённый до последнего валидного блока текст — индексация
 * не падает, а достаёт то, что уже корректно.
 */
import postcss from "postcss"
import type { Root, Rule, AtRule, Declaration } from "postcss"
import { bodySha256 } from "./types"

export interface CssRuleInfo {
  selector: string
  /** Атомарные цели: '#id', '.class', 'tag', '[data-x]'. */
  targets: string[]
  startLine: number
  endLine: number
  startCol: number
  endCol: number
  props: string[]
  important: string[]
  bodySha256: string
  /** Селектор задаёт CSS-переменные (для приоритеты в FTS). */
  inRoot: boolean
}

export interface CssVarDecl {
  name: string
  value: string
  line: number
  scope: string
}

export interface CssAtRuleInfo {
  kind: "keyframes" | "import" | "layer"
  name: string
  line: number
  href?: string
}

export interface CssExtractResult {
  rules: CssRuleInfo[]
  vars: CssVarDecl[]
  atRules: CssAtRuleInfo[]
  /** Комментарии файла с координатами — для FTS-поиска по русским описаниям. */
  comments: Array<{ text: string; line: number }>
  syntaxOk: boolean
}

/** Разбивка селектора на атомарные цели. */
export function atomicTargets(selector: string): string[] {
  const out: string[] = []
  for (const compound of selector.split(/[,\s>+~]+/)) {
    const trimmed = compound.trim()
    if (!trimmed) continue
    const matches = trimmed.match(/#[A-Za-z_][\w-]*|\.[A-Za-z_][\w-]*|\[[^\]]+\]|[A-Za-z][\w-]*|--[\w-]+/g)
    if (matches) out.push(...matches)
  }
  return [...new Set(out)]
}

function parseSafe(css: string): { root: Root | null; ok: boolean } {
  try {
    return { root: postcss.parse(css), ok: true }
  } catch {
    // Восстановление до последнего валидного '}' — файл мог быть в правке.
    const lastBrace = css.lastIndexOf("}")
    if (lastBrace > 0) {
      try {
        return { root: postcss.parse(css.slice(0, lastBrace + 1)), ok: false }
      } catch { return { root: null, ok: false } }
    }
    return { root: null, ok: false }
  }
}

/** Полное извлечение CSS-структуры (файл .css или блок <style>). */
export function extractCss(css: string): CssExtractResult {
  const { root, ok } = parseSafe(css)
  const result: CssExtractResult = { rules: [], vars: [], atRules: [], comments: [], syntaxOk: ok }
  if (!root) return result

  const walk = (node: Root | postcss.Container) => {
    for (const child of node.nodes ?? []) {
      if (child.type === "comment") {
        const comment = child as postcss.Comment
        const text = (comment.text ?? "").trim()
        if (text && text.length > 3) result.comments.push({ text: text.slice(0, 160), line: comment.source?.start?.line ?? 1 })
        continue
      }
      if (child.type === "atrule") {
        const at = child as AtRule
        const name = at.name.toLowerCase()
        // ТЗ-c18 v2 (этап D): LESS-переменная @x: value — postcss отдаёт её
        // atrule-узлом с name "x:" и без блока.
        if (name.endsWith(":") && !at.nodes) {
          result.vars.push({ name: `@${at.name.slice(0, -1)}`, value: (at.params ?? "").trim(), line: at.source?.start?.line ?? 1, scope: ":root" })
          continue
        }
        if (name === "keyframes") {
          result.atRules.push({ kind: "keyframes", name: at.params?.trim() ?? "", line: at.source?.start?.line ?? 1 })
        } else if (name === "import" && at.params) {
          const href = /["']([^"']+)["']/.exec(at.params)?.[1] ?? at.params
          result.atRules.push({ kind: "import", name: href, line: at.source?.start?.line ?? 1, href })
        } else if (name === "layer") {
          result.atRules.push({ kind: "layer", name: at.params?.trim() ?? "", line: at.source?.start?.line ?? 1 })
        }
        walk(at)
      } else if (child.type === "decl") {
        // ТЗ-c18 v2 (этап D): SCSS/LESS-переменные верхнего уровня ($x / @x).
        const d = child as Declaration
        if (/^[$@]/.test(d.prop) || d.prop.startsWith("--")) {
          result.vars.push({ name: d.prop, value: (d.value ?? "").trim(), line: d.source?.start?.line ?? 1, scope: ":root" })
        }
      } else if (child.type === "rule") {
        const rule = child as Rule
        const selector = rule.selector
        const startLine = rule.source?.start?.line ?? 1
        const endLine = rule.source?.end?.line ?? startLine
        const startCol = rule.source?.start?.column ?? 1
        const endCol = rule.source?.end?.column ?? startCol
        const isRootScope = /(^|,)\s*:root\b/.test(selector) || /(^|,)\s*\[data-theme/i.test(selector)
        const info: CssRuleInfo = {
          selector: selector.replace(/\s+/g, " ").trim(),
          targets: atomicTargets(selector),
          startLine,
          endLine,
          startCol,
          endCol,
          props: [],
          important: [],
          bodySha256: bodySha256(rule.toString()),
          inRoot: isRootScope,
        }
        for (const decl of rule.nodes ?? []) {
          if (decl.type === "decl") {
            const d = decl as Declaration
            const prop = d.prop.toLowerCase()
            info.props.push(prop)
            if (d.important) info.important.push(prop)
            if (prop.startsWith("--") || /^[$@]/.test(prop)) {
              result.vars.push({ name: prop, value: (d.value ?? "").trim(), line: d.source?.start?.line ?? startLine, scope: selector })
            }
          }
        }
        result.rules.push(info)
        walk(rule)
      }
    }
  }
  walk(root)
  return result
}

export interface InlineStyleAnalysis {
  props: string[]
  important: string[]
  /** Локально объявленные CSS-переменные тега: style="--cols: 4". */
  definedVars: string[]
  /** Читаемые переменные: style="color: var(--brand)". */
  usedVars: string[]
}

/**
 * Разбор внутритегового style="...": виртуальная обёртка __inline__{ ... }
 * разбирается декларационным сканером postcss.
 */
export function analyzeInlineStyle(attrValue: string): InlineStyleAnalysis {
  const out: InlineStyleAnalysis = { props: [], important: [], definedVars: [], usedVars: [] }
  const wrapped = `__inline__{\n${attrValue.replace(/<%[\s\S]*?%>|{{[\s\S]*?}}/g, m => " ".repeat(m.length))}\n}`
  try {
    const root = postcss.parse(wrapped)
    root.walkDecls(decl => {
      const prop = decl.prop.toLowerCase()
      out.props.push(prop)
      if (decl.important) out.important.push(prop)
      if (prop.startsWith("--")) out.definedVars.push(prop)
      const matches = (decl.value ?? "").matchAll(/var\(\s*(--[\w-]+)/g)
      for (const m of matches) out.usedVars.push(m[1])
    })
  } catch {
    // Фоллбэк без postcss: построчный разбор «prop: value;».
    for (const chunk of attrValue.split(";")) {
      const idx = chunk.indexOf(":")
      if (idx <= 0) continue
      const prop = chunk.slice(0, idx).trim().toLowerCase()
      const value = chunk.slice(idx + 1).trim()
      if (!/^-?-[\w-]+$/.test(prop)) continue
      out.props.push(prop)
      if (value.includes("!important")) out.important.push(prop)
      if (prop.startsWith("--")) out.definedVars.push(prop)
      for (const m of value.matchAll(/var\(\s*(--[\w-]+)/g)) out.usedVars.push(m[1])
    }
  }
  out.props = [...new Set(out.props)]
  out.important = [...new Set(out.important)]
  out.definedVars = [...new Set(out.definedVars)]
  out.usedVars = [...new Set(out.usedVars)]
  return out
}

/**
 * Детектор INLINE_OVERRIDES_CSS: свойство задано одновременно в CSS-правиле,
 * матчатущем элемент (#id или .class), и в атрибуте style="..." на этом
 * элементе (или содержит !important) — классическая боль «правка .css
 * не работает из-за забытого инлайнового стиля».
 */
export interface InlineOverrideMatch {
  prop: string
  ruleSelector: string
  ruleLine: number
  inlineLine: number
  inlineImportant: boolean
}

export function detectInlineOverrides(
  element: { id?: string; classes: string[] },
  inline: InlineStyleAnalysis,
  inlineLine: number,
  rules: CssRuleInfo[],
): InlineOverrideMatch[] {
  const out: InlineOverrideMatch[] = []
  const candidates = rules.filter(rule =>
    rule.targets.some(target =>
      (element.id && target === `#${element.id}`) ||
      element.classes.some(cls => target === `.${cls}`),
    ),
  )
  for (const rule of candidates) {
    for (const prop of rule.props) {
      if (inline.props.includes(prop)) {
        out.push({
          prop,
          ruleSelector: rule.selector,
          ruleLine: rule.startLine,
          inlineLine,
          inlineImportant: inline.important.includes(prop),
        })
      }
    }
  }
  return out
}
