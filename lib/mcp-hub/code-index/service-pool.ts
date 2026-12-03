/**
 * c19 (P1 §5.2) / tz13-c20 (P2): LRU-пул открытых индексов кода по корню
 * проекта — потолок одновременно открытых служб и idle-TTL. Прежний Map рос
 * неограниченно; idle-TTL срабатывает и без добавления нового проекта
 * (ленивый периодический sweep с интервалом < TTL, .unref() не держит процесс).
 *
 * ARCH5 §3.5: вынесено из code-index/service.ts (бюджет ≤ 800 строк);
 * пул обобщён фабрикой — без циклического импорта сервиса.
 */
export interface PooledService<S> {
  close(): Promise<void>
  updateSettings(provider: () => S): void
}

export class ServicePool<T extends PooledService<S>, S> {
  readonly services = new Map<string, T>()
  private readonly lastUsedAt = new Map<string, number>()
  private sweepTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly factory: (root: string, settings: () => S) => T, readonly max: number, readonly idleTtlMs: number) {}

  get sweepIntervalMs(): number {
    return Math.floor(this.idleTtlMs / 2)
  }

  /** Служба для корня (один экземпляр на корень). */
  get(root: string, settings: () => S): T {
    let service = this.services.get(root)
    if (!service) {
      service = this.factory(root, settings)
      this.services.set(root, service)
      this.lastUsedAt.set(root, Date.now())
      this.ensureSweepTimer()
      this.evictIdle()
    } else {
      service.updateSettings(settings)
      this.lastUsedAt.set(root, Date.now())
    }
    return service
  }

  /** Закрытие неактивных служб: idle > TTL — всегда; сверх потолка — LRU. */
  evictIdle(): void {
    const now = Date.now()
    for (const [root, lastUsedAt] of this.lastUsedAt) {
      if (now - lastUsedAt < this.idleTtlMs) continue
      const idle = this.services.get(root)
      this.services.delete(root)
      this.lastUsedAt.delete(root)
      void idle?.close().catch(() => {})
    }
    while (this.services.size > this.max) {
      let oldestRoot: string | null = null
      let oldestAt = Infinity
      for (const [root, at] of this.lastUsedAt) {
        if (at < oldestAt) { oldestAt = at; oldestRoot = root }
      }
      if (!oldestRoot) break
      const oldest = this.services.get(oldestRoot)
      this.services.delete(oldestRoot)
      this.lastUsedAt.delete(oldestRoot)
      void oldest?.close().catch(() => {})
    }
  }

  /** Закрытие всех служб (хуки остановки хаба). */
  async closeAll(): Promise<void> {
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null }
    const closing = [...this.services.values()].map(service => service.close())
    this.services.clear()
    this.lastUsedAt.clear()
    await Promise.all(closing)
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer) return
    this.sweepTimer = setInterval(() => {
      this.evictIdle()
      if (!this.services.size && this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null }
    }, this.sweepIntervalMs)
    this.sweepTimer.unref?.()
  }
}
