interface Waiter { resolve: (release: () => void) => void; reject: (error: unknown) => void; signal?: AbortSignal; aborted: () => void }
/** FIFO work queue with bounded length; waiting work never starts after cancellation. */
export class ResourceGate {
  private active = 0
  private waiting: Waiter[] = []
  private closed = false
  constructor(private concurrency: number, private maxWaiting = 32) {}
  async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal)
    try { signal?.throwIfAborted(); return await work() } finally { release() }
  }
  private acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted()
    if (this.closed) return Promise.reject(new Error("Очередь задач закрыта"))
    if (this.active < this.concurrency) { this.active++; return Promise.resolve(this.release()) }
    if (this.waiting.length >= this.maxWaiting) return Promise.reject(new Error("Очередь тяжёлых операций заполнена. Повторите после завершения текущих задач"))
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal, aborted: () => {
        const index = this.waiting.indexOf(waiter)
        if (index >= 0) this.waiting.splice(index, 1)
        signal?.removeEventListener("abort", waiter.aborted)
        reject(signal?.reason ?? new Error("Операция отменена"))
      } }
      this.waiting.push(waiter); signal?.addEventListener("abort", waiter.aborted, { once: true })
    })
  }
  private release(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true; this.active--
      while (!this.closed && this.active < this.concurrency && this.waiting.length) {
        const next = this.waiting.shift()!
        next.signal?.removeEventListener("abort", next.aborted)
        if (next.signal?.aborted) { next.reject(next.signal.reason); continue }
        this.active++; next.resolve(this.release())
      }
    }
  }
  close() {
    this.closed = true
    for (const waiter of this.waiting.splice(0)) { waiter.signal?.removeEventListener("abort", waiter.aborted); waiter.reject(new Error("Очередь задач закрыта")) }
  }
}
