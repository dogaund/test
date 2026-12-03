"use client"

/**
 * Подсветка совпадений поиска в тексте.
 *
 * Единственная реализация на оба места: список результатов в сайдбаре и
 * сообщения открытого чата. Цвет — яркая сплошная заливка зелёным токеном
 * --success с контрастным текстом: совпадение должно бросаться в глаза и на
 * фоне сообщения, и среди цветных токенов кода (oneDark), где полупрозрачный
 * фон терялся.
 */

import type React from "react"

/** Единый класс метки — сплошной success-фон, тёмный текст, лёгкое скругление. */
export const MARK_CLASS = "rounded-sm bg-success px-0.5 font-medium text-success-foreground"

/**
 * Режет текст на куски и оборачивает все вхождения запроса (регистронезависимо)
 * в <mark>. Пустой запрос возвращает текст как есть — вызывающему не нужно
 * ветвиться. Ключ — позиция вхождения: стабильна для данного текста.
 */
export function highlightText(text: string, query: string): React.ReactNode {
  const q = query.trim().toLowerCase()
  if (!q || !text) return text
  const lower = text.toLowerCase()
  if (!lower.includes(q)) return text
  const parts: React.ReactNode[] = []
  let i = 0
  for (;;) {
    const idx = lower.indexOf(q, i)
    if (idx === -1) {
      parts.push(text.slice(i))
      break
    }
    if (idx > i) parts.push(text.slice(i, idx))
    parts.push(
      <mark key={idx} className={MARK_CLASS}>
        {text.slice(idx, idx + q.length)}
      </mark>,
    )
    i = idx + q.length
  }
  return parts
}

/* ------------------------------------------------------------------ */
/* Подсветка внутри код-блоков (Prism)                                  */
/* ------------------------------------------------------------------ */

/** Узел hast-дерева, которое строит react-syntax-highlighter. */
export interface HastNode {
  type: "element" | "text"
  value?: string
  tagName?: string
  properties?: { className?: string[]; [key: string]: unknown }
  children?: HastNode[]
}

/**
 * Помечает вхождения запроса в уже построенном Prism-дереве токенов.
 *
 * В поток Prism не вмешиваемся: он сам разложил код на токены со стилями.
 * Мы лишь режем ТЕКСТОВЫЕ узлы на «до / совпадение / после», заворачивая
 * совпадение в <mark> — стили родительского токена наследуются, раскраска
 * синтаксиса не страдает.
 *
 * Ограничение принято сознательно: совпадение, разрезанное Prism'ом на
 * несколько токенов (например запрос "const sum" — keyword + идентификатор),
 * не пометится. Для типичных поисковых запросов (имя переменной, слово,
 * фраза в строке) совпадение живёт внутри одного токена.
 */
export function markMatchesInHast(nodes: HastNode[], query: string): HastNode[] {
  const q = query.trim().toLowerCase()
  if (!q) return nodes

  // Те же классы, что у текстовых меток — единый вид подсветки везде.
  const markNode = (value: string): HastNode => ({
    type: "element",
    tagName: "mark",
    properties: { className: MARK_CLASS.split(" ") },
    children: [{ type: "text", value }],
  })

  const walk = (node: HastNode): HastNode => {
    if (node.type === "text") {
      const text = node.value ?? ""
      const lower = text.toLowerCase()
      if (!lower.includes(q)) return node
      const out: HastNode[] = []
      let i = 0
      for (;;) {
        const idx = lower.indexOf(q, i)
        if (idx === -1) {
          if (i < text.length) out.push({ type: "text", value: text.slice(i) })
          break
        }
        if (idx > i) out.push({ type: "text", value: text.slice(i, idx) })
        out.push(markNode(text.slice(idx, idx + q.length)))
        i = idx + q.length
      }
      // Текстовый узел превратился в несколько — оборачиваем нейтральным
      // span, чтобы сигнатура walk оставалась «узел → узел». className
      // обязателен даже пустой: createElement библиотеки зовёт
      // properties.className.filter(...) без проверки на undefined.
      return { type: "element", tagName: "span", properties: { className: [] }, children: out }
    }
    if (node.children?.length) {
      return { ...node, children: node.children.map(walk) }
    }
    return node
  }

  return nodes.map(walk)
}
