"use client"
import { useCallback, useMemo, useSyncExternalStore } from "react"
import type { Dispatch, SetStateAction } from "react"

const EVENT = "mcp-hub-ui-change"
const memory = new Map<string, string>()
function subscribe(update: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null) memory.clear()
    else memory.delete(event.key)
    update()
  }
  window.addEventListener("storage", onStorage)
  window.addEventListener(EVENT, update)
  return () => { window.removeEventListener("storage", onStorage); window.removeEventListener(EVENT, update) }
}

export function useUiPreference<T extends string>(key: string, fallback: T, allowed: readonly T[]): [T, Dispatch<SetStateAction<T>>] {
  const read = useCallback(() => {
    const cached = memory.get(key) as T | undefined
    if (cached !== undefined) return allowed.includes(cached) ? cached : fallback
    try { const value = localStorage.getItem(key) as T; return allowed.includes(value) ? value : fallback } catch { return fallback }
  }, [key, fallback, allowed])
  const value = useSyncExternalStore(subscribe, read, () => fallback)
  const set = useCallback((action: SetStateAction<T>) => {
    const next = typeof action === "function" ? action(read()) : action
    memory.set(key, next)
    try { localStorage.setItem(key, next) } catch { /* memory fallback keeps controls usable */ }
    window.dispatchEvent(new Event(EVENT))
  }, [key, read])
  return [value, set]
}

export function useBooleanUiPreference(key: string, fallback: boolean): [boolean, Dispatch<SetStateAction<boolean>>] {
  const [value, set] = useUiPreference<"1" | "0">(key, fallback ? "1" : "0", ["1", "0"])
  const setBoolean = useCallback((action: SetStateAction<boolean>) => set((current) => (typeof action === "function" ? action(current === "1") : action) ? "1" : "0"), [set])
  return [value === "1", setBoolean]
}

export function useJsonUiPreference<T>(key: string, fallback: T, normalize: (raw: unknown) => T): [T, Dispatch<SetStateAction<T>>] {
  const fallbackRaw = JSON.stringify(fallback)
  const read = useCallback(() => {
    if (memory.has(key)) return memory.get(key)!
    try { return localStorage.getItem(key) ?? fallbackRaw } catch { return fallbackRaw }
  }, [key, fallbackRaw])
  const raw = useSyncExternalStore(subscribe, read, () => fallbackRaw)
  const parse = useCallback((value: string): T => {
    try { return normalize(JSON.parse(value)) } catch { return normalize(JSON.parse(fallbackRaw)) }
  }, [normalize, fallbackRaw])
  const value = useMemo(() => parse(raw), [parse, raw])
  const set = useCallback((action: SetStateAction<T>) => {
    const next = typeof action === "function" ? (action as (previous: T) => T)(parse(read())) : action
    const serialized = JSON.stringify(normalize(next))
    memory.set(key, serialized)
    try { localStorage.setItem(key, serialized) } catch { /* memory fallback keeps controls usable */ }
    window.dispatchEvent(new Event(EVENT))
  }, [key, read, parse, normalize])
  return [value, set]
}
