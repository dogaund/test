"use client"

/**
 * Текст сообщения ассистента с полноценными код-блоками.
 *
 * Текст режется по ```-заборам: обычные куски рендерятся как раньше
 * (whitespace-pre-wrap), а код — карточкой с автоподсветкой, сворачиванием
 * и кнопкой «копировать». Кнопка сидит в абсолютной позиции над правым верхним
 * углом ОКНА кода (скроллится содержимое под ней) — то есть всегда под рукой,
 * сколько бы ни мотали код внутри блока.
 *
 * PrismLight вместо полного Prism: полный тянет все грамматики (~сотни КБ),
 * а в чате реально встречается узкий набор языков — регистрируем только его.
 * Неизвестный язык откатывается в plain-text без подсветки, это безопасно.
 */

import { useMemo, useState } from "react"
import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react"
import { PrismLight as SyntaxHighlighter } from "react-syntax-highlighter"
import tsx from "react-syntax-highlighter/dist/esm/languages/prism/tsx"
import typescript from "react-syntax-highlighter/dist/esm/languages/prism/typescript"
import javascript from "react-syntax-highlighter/dist/esm/languages/prism/javascript"
import jsx from "react-syntax-highlighter/dist/esm/languages/prism/jsx"
import json from "react-syntax-highlighter/dist/esm/languages/prism/json"
import css from "react-syntax-highlighter/dist/esm/languages/prism/css"
import markup from "react-syntax-highlighter/dist/esm/languages/prism/markup"
import bash from "react-syntax-highlighter/dist/esm/languages/prism/bash"
import python from "react-syntax-highlighter/dist/esm/languages/prism/python"
import sql from "react-syntax-highlighter/dist/esm/languages/prism/sql"
import yaml from "react-syntax-highlighter/dist/esm/languages/prism/yaml"
import diff from "react-syntax-highlighter/dist/esm/languages/prism/diff"
import { oneDark } from "react-syntax-highlighter/dist/esm/styles/prism"
import { createElement } from "react-syntax-highlighter"
import { highlightText, markMatchesInHast, type HastNode } from "./highlight"

SyntaxHighlighter.registerLanguage("tsx", tsx)
SyntaxHighlighter.registerLanguage("typescript", typescript)
SyntaxHighlighter.registerLanguage("javascript", javascript)
SyntaxHighlighter.registerLanguage("jsx", jsx)
SyntaxHighlighter.registerLanguage("json", json)
SyntaxHighlighter.registerLanguage("css", css)
SyntaxHighlighter.registerLanguage("markup", markup)
SyntaxHighlighter.registerLanguage("bash", bash)
SyntaxHighlighter.registerLanguage("python", python)
SyntaxHighlighter.registerLanguage("sql", sql)
SyntaxHighlighter.registerLanguage("yaml", yaml)
SyntaxHighlighter.registerLanguage("diff", diff)

/** Синонимы из ```-заборов → зарегистрированные грамматики Prism. */
const LANG_ALIASES: Record<string, string> = {
  js: "javascript",
  javascript: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  jsx: "jsx",
  json: "json",
  css: "css",
  html: "markup",
  xml: "markup",
  svg: "markup",
  markup: "markup",
  sh: "bash",
  bash: "bash",
  shell: "bash",
  zsh: "bash",
  py: "python",
  python: "python",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  diff: "diff",
  patch: "diff",
}

type Segment = { kind: "text"; text: string } | { kind: "code"; lang: string; code: string }

/**
 * Разбор текста на обычные куски и ```-блоки. Незакрытый забор (стрим ещё
 * идёт) считается код-блоком до конца текста — так код подсвечивается уже
 * во время печати, без «мигания» сырым текстом до закрытия забора.
 */
function splitFences(text: string): Segment[] {
  const segments: Segment[] = []
  const re = /^```([\w-]*)[^\n]*\n([\s\S]*?)(?:^```\s*$|\n```\s*$)/gm
  let last = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) segments.push({ kind: "text", text: text.slice(last, m.index) })
    segments.push({ kind: "code", lang: m[1]?.toLowerCase() ?? "", code: m[2].replace(/\n$/, "") })
    last = m.index + m[0].length
  }
  const tail = text.slice(last)
  // Хвост с незакрытым забором — код в процессе стрима.
  const open = tail.match(/^```([\w-]*)[^\n]*\n([\s\S]*)$/m)
  if (open && open.index !== undefined) {
    if (open.index > 0) segments.push({ kind: "text", text: tail.slice(0, open.index) })
    segments.push({ kind: "code", lang: open[1]?.toLowerCase() ?? "", code: open[2] })
  } else if (tail) {
    segments.push({ kind: "text", text: tail })
  }
  return segments
}

/** Карточка код-блока: подсветка, сворачивание, копирование. */
function CodeBlock({ lang, code, highlight }: { lang: string; code: string; highlight?: string }) {
  const [open, setOpen] = useState(true)
  const [copied, setCopied] = useState(false)
  const language = LANG_ALIASES[lang] ?? "text"
  const lineCount = useMemo(() => code.split("\n").length, [code])

  // Поисковая подсветка внутри кода: НЕ вставляем React-узлы в поток Prism,
  // а пост-обрабатываем построенное им дерево токенов (renderer) — метки
  // вклиниваются в текстовые узлы, стили токенов сохраняются.
  const q = highlight?.trim() ?? ""
  const renderer = useMemo(() => {
    if (!q) return undefined
    // Типы rendererNode/rendererProps библиотека не экспортирует — берём их
    // через ComponentProps и приводим на границе: структурно HastNode совпадает.
    const r: NonNullable<React.ComponentProps<typeof SyntaxHighlighter>["renderer"]> = ({
      rows,
      stylesheet,
      useInlineStyles,
    }) =>
      markMatchesInHast(rows as unknown as HastNode[], q).map((node, index) =>
        createElement({
          node: node as unknown as (typeof rows)[number],
          stylesheet,
          useInlineStyles,
          key: `row-${index}`,
        }),
      )
    return r
  }, [q])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Клипборд может быть недоступен (http, старые браузеры) — молча пропускаем.
    }
  }

  return (
    <div className="my-2 overflow-hidden rounded-md border border-border/60 bg-[#1d1f21]">
      <div className="flex items-center gap-2 border-b border-border/60 bg-muted/30 px-2 py-1">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
          aria-expanded={open}
          aria-label={open ? "свернуть код" : "развернуть код"}
        >
          {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
          <span className="font-mono">{lang || "код"}</span>
          <span className="opacity-60">
            {lineCount} строк{lineCount % 10 === 1 && lineCount % 100 !== 11 ? "а" : ""}
          </span>
        </button>
        {/* Кнопка в шапке — для свёрнутого состояния: скопировать можно не разворачивая. */}
        {!open && <CopyButton copied={copied} onClick={copy} className="ml-auto" />}
      </div>
      {open && (
        <div className="relative">
          {/* Абсолютная позиция над ОКНОМ кода (скролл идёт в элементе ниже),
              поэтому кнопка не уезжает ни при вертикальной, ни при
              горизонтальной прокрутке — ровно «следует за скроллом». */}
          <CopyButton copied={copied} onClick={copy} className="absolute right-2 top-2 z-10" />
          <div className="max-h-96 overflow-auto">
            <SyntaxHighlighter
              language={language}
              style={oneDark}
              customStyle={{ margin: 0, padding: "0.75rem", background: "transparent", fontSize: "0.75rem", lineHeight: 1.6 }}
              codeTagProps={{ style: { fontFamily: "var(--font-mono, ui-monospace, monospace)" } }}
              renderer={renderer}
            >
              {code}
            </SyntaxHighlighter>
          </div>
        </div>
      )}
    </div>
  )
}

function CopyButton({ copied, onClick, className }: { copied: boolean; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center gap-1 rounded border border-border/60 bg-background/80 px-1.5 py-1 text-[10px] text-muted-foreground backdrop-blur transition-colors hover:bg-muted hover:text-foreground ${className ?? ""}`}
      aria-label="копировать код"
      title="копировать код"
    >
      {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
      {copied ? "скопировано" : "копировать"}
    </button>
  )
}

/**
 * Текст сообщения: обычные куски + код-блоки с подсветкой.
 *
 * highlight — запрос из поиска по чатам: в текстовых кусках совпадения
 * оборачиваются в <mark> напрямую, в код-блоках — пост-обработкой
 * Prism-дерева (см. CodeBlock), чтобы не ломать раскраску синтаксиса.
 */
export function MessageText({ text, highlight }: { text: string; highlight?: string }) {
  const segments = useMemo(() => splitFences(text), [text])
  return (
    <div className="text-sm">
      {segments.map((s, i) =>
        s.kind === "text" ? (
          <p key={i} className="whitespace-pre-wrap leading-relaxed">
            {highlight ? highlightText(s.text, highlight) : s.text}
          </p>
        ) : (
          <CodeBlock key={i} lang={s.lang} code={s.code} highlight={highlight} />
        ),
      )}
    </div>
  )
}
