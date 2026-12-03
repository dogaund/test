/** LRU bounded by both retained bytes and entry count. Oversize values are not cached. */
export class BoundedCache<K, V> extends Map<K, V> {
  private weights = new Map<K, number>()
  private used = 0
  constructor(private maxEntries: number, private maxBytes: number, private weigh: (value: V, key: K) => number) { super() }
  get retainedBytes() { return this.used }
  override get(key: K): V | undefined {
    const value = super.get(key)
    if (super.has(key)) { const weight = this.weights.get(key)!; this.weights.delete(key); this.weights.set(key, weight) }
    return value
  }
  override set(key: K, value: V): this {
    this.delete(key)
    const weight = Math.max(0, this.weigh(value, key))
    if (!Number.isFinite(weight) || weight > this.maxBytes) return this
    super.set(key, value); this.weights.set(key, weight); this.used += weight
    while (this.size > this.maxEntries || this.used > this.maxBytes) this.delete(this.weights.keys().next().value!)
    return this
  }
  override delete(key: K): boolean {
    this.used -= this.weights.get(key) ?? 0; this.weights.delete(key)
    return super.delete(key)
  }
  override clear(): void { super.clear(); this.weights.clear(); this.used = 0 }
}
export function jsonBytes(value: unknown): number {
  try { return (JSON.stringify(value)?.length ?? 0) * 2 } catch { return Infinity }
}
