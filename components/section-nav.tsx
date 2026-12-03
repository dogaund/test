"use client"

export function SectionNav<T extends string>({ label, value, items, onChange }: {
  label: string; value: T; items: Array<{ id: T; label: string }>; onChange: (value: T) => void
}) {
  return <nav aria-label={label} className="flex flex-wrap gap-1 rounded-lg border bg-muted/20 p-1">
    {items.map(item => <button type="button" key={item.id} aria-current={value === item.id ? "page" : undefined}
      className={`rounded-md px-3 py-2 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring ${value === item.id ? "bg-background font-medium text-foreground shadow-sm" : "text-muted-foreground hover:bg-muted hover:text-foreground"}`}
      onClick={() => onChange(item.id)}>{item.label}</button>)}
  </nav>
}
