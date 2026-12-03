"use client"
import { HelpTip } from "./help-tip"
import { useEffect, useState } from "react"
import useSWR from "swr"
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card"
import { Switch } from "./ui/switch"
import { UI_EXPERIMENTS, EXPERIMENT_NAMES, DEFAULT_EXPERIMENTS, REMOVED_EXPERIMENTS } from "@/lib/mcp-hub/defaults/experiments"

/**
 * ТЗ(13): методики экономии токенов, прошедшие живой замер (H2, H4, H3).
 * Удалённые методики перечислены с вердиктами и не переключаются (ARCH7 7.1);
 * explore-scout и phase-checkpoint заморожены до живого A/B X9.
 */
const REJECTED = REMOVED_EXPERIMENTS

export function ExperimentsSettingsCard() {
  const { data, mutate, error } = useSWR("/api/config", async (url: string) => {
    const res = await fetch(url)
    if (!res.ok) throw new Error("Ошибка загрузки настроек")
    return res.json()
  }, { refreshInterval: 15000 })
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const enabled: string[] = Array.isArray(data?.experiments) ? data.experiments : [...DEFAULT_EXPERIMENTS]

  useEffect(() => { if (notice) { const t = setTimeout(() => setNotice(""), 6000); return () => clearTimeout(t) } }, [notice])

  async function toggle(name: string, on: boolean) {
    setBusy(true); setNotice("")
    const next = new Set(enabled)
    if (on) next.add(name)
    else next.delete(name)
    // В настройках храним только известные имена методик.
    const list = [...next].filter(n => (EXPERIMENT_NAMES as readonly string[]).includes(n))
    try {
      const res = await fetch("/api/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ experiments: list }),
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error ?? "Не удалось сохранить")
      await mutate()
      setNotice("Сохранено; применяется к следующим вызовам инструментов.")
    } catch (e) {
      setNotice(String(e))
    } finally {
      setBusy(false)
    }
  }

  // ТЗ-5 (S5-hard): отдельная галочка (не experiment) — жёсткий файрвол
  // прямых чтений оркестратора ROUTER. Действует со следующего хода агента.
  async function toggleFirewall(on: boolean) {
    setBusy(true); setNotice("")
    try {
      const res = await fetch("/api/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ routerReadFirewall: on }),
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error ?? "Не удалось сохранить")
      await mutate()
      setNotice(on
        ? "Файрвол включён: действует на следующие ходы агента в режиме «Роутер»."
        : "Файрвол выключен: осталось мягкое напоминание в <state>.")
    } catch (e) {
      setNotice(String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Методики экономии ТЗ(13)</CardTitle>
        <p className="text-xs text-muted-foreground">
          Замеренные методики включаются галочками и сохраняются в настройках хаба. Переменная окружения
          MCP_HUB_EXPERIMENT добавляет методики поверх галочек (для бенчей).
        </p>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {error && <p role="alert">{String(error)}</p>}
        {UI_EXPERIMENTS.map(item => (
          <div key={item.name} className="flex items-start justify-between gap-3">
            <label className="flex flex-col gap-1">
              <span>{item.label}</span>
              <span className="text-xs text-muted-foreground">{item.effect}</span>
            </label>
            <Switch
              disabled={busy}
              checked={enabled.includes(item.name)}
              onCheckedChange={on => void toggle(item.name, on)}
              aria-label={item.label}
            />
          </div>
        ))}
        <details className="space-y-2 rounded border p-3">
          <summary className="cursor-pointer text-xs">Удалённые методики</summary>
          {REJECTED.map(item => (
            <div key={item.name} className="flex items-center gap-2 text-xs">
              <HelpTip>{item.verdict}</HelpTip>
              <span className="text-muted-foreground line-through">{item.label}</span>
              <span className="text-muted-foreground">— {item.verdict}</span>
            </div>
          ))}
        </details>
        {/* ТЗ-5 (S5-hard, решение владельца 17.11.2026): жёсткий файрвол прямых
            чтений оркестратора. Не experiment (нет A/B-порога включения) —
            отдельная галочка настроек, включена по умолчанию. */}
        <div className="flex items-start justify-between gap-3 border-t pt-3">
          <label className="flex flex-col gap-1">
            <span>Файрвол прямых чтений (режим «Роутер»)</span>
            <span className="text-xs text-muted-foreground">
              После порога разведки хода (12k токенов или 8 чтений) прямые read-only вызовы
              оркестратора отклоняются с указанием использовать delegate_explore. Правки и
              команды не ограничены; при недоступных воркерах файрвол открывается сам.
            </span>
          </label>
          <Switch
            disabled={busy}
            checked={data?.routerReadFirewall !== false}
            onCheckedChange={on => void toggleFirewall(on)}
            aria-label="Файрвол прямых чтений оркестратора"
          />
        </div>
        {notice && <p role="status" className="text-xs">{notice}</p>}
      </CardContent>
    </Card>
  )
}
