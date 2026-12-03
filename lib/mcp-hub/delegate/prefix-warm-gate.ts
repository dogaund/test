/** Anthropic открывает запись кэша только после начала ответа первого запроса: остальные подзапросы с общим префиксом ждут этого события. */
export class PrefixWarmGate {
  private readonly groups = new Map<string, { promise: Promise<void>; release: () => void }>()
  constructor(private readonly timeoutMs = 15000) {}
  /** Первый участник группы получает `release` (вызвать на первом событии ответа), остальные — `wait`. */
  join(key: string): { leader: boolean; release: () => void; wait: () => Promise<void> } {
    const existing = this.groups.get(key)
    if (existing) return { leader: false, release: () => {}, wait: () => this.bounded(existing.promise) }
    let release = () => {}
    const promise = new Promise<void>(resolve => { release = resolve })
    const group = { promise, release }
    this.groups.set(key, group)
    return { leader: true, release: group.release, wait: () => Promise.resolve() }
  }
  private bounded(promise: Promise<void>): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, this.timeoutMs)
      void promise.then(() => { clearTimeout(timer); resolve() })
    })
  }
}
export const subtaskPrefixKey = (tools: readonly string[] | undefined): string => [...(tools ?? [])].sort().join('|')
