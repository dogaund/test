/** Stop presentation timers completely while the browser tab is hidden. */
export function visibleInterval(tick: () => void, interval: number): () => void {
  let timer: ReturnType<typeof setInterval> | undefined
  const start = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = document.hidden ? undefined : setInterval(tick, interval)
  }
  const changed = () => { start(); if (!document.hidden) tick() }
  start()
  document.addEventListener("visibilitychange", changed)
  return () => { if (timer !== undefined) clearInterval(timer); document.removeEventListener("visibilitychange", changed) }
}
