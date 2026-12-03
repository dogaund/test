import { expect, it, vi } from 'vitest'
import { PrefixWarmGate, subtaskPrefixKey } from '@/lib/mcp-hub/delegate/prefix-warm-gate'

it('20.6: второй подзапрос с тем же префиксом ждёт первого события лидера', async () => {
  const gate = new PrefixWarmGate(5000), order: string[] = []
  const first = gate.join('a'), second = gate.join('a')
  expect(first.leader).toBe(true);expect(second.leader).toBe(false)
  const follower = second.wait().then(() => order.push('follower'))
  await Promise.resolve()
  expect(order).toEqual([])
  order.push('leader-event');first.release()
  await follower
  expect(order).toEqual(['leader-event', 'follower'])
})
it('20.6: разные префиксы не ждут друг друга', async () => {
  const gate = new PrefixWarmGate(5000)
  gate.join(subtaskPrefixKey(['a', 'b']))
  const other = gate.join(subtaskPrefixKey(['c']))
  expect(other.leader).toBe(true)
  await other.wait()
  expect(subtaskPrefixKey(['b', 'a'])).toBe(subtaskPrefixKey(['a', 'b']))
})
it('20.6: если лидер молчит, ожидание ограничено таймаутом', async () => {
  vi.useFakeTimers()
  const gate = new PrefixWarmGate(1000)
  gate.join('x')
  const done = vi.fn()
  void gate.join('x').wait().then(done)
  await vi.advanceTimersByTimeAsync(999);expect(done).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2);expect(done).toHaveBeenCalled()
  vi.useRealTimers()
})
