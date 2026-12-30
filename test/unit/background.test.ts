// background 单测：和 native host 的连接 —— 回复发回原连接、断线立即中止并自己重连
import { expect, jest, mock, test } from 'bun:test'

type Fn = (...a: any[]) => any
const hub = () => { const ls: Fn[] = []; return { addListener: (f: Fn) => void ls.push(f), fire: (...a: any[]) => ls.forEach((f) => f(...a)) } }
const ports: any[] = []
const alarms = hub()
;(globalThis as any).chrome = {
  runtime: {
    lastError: undefined,
    onStartup: hub(),
    onInstalled: hub(),
    connectNative: () => {
      const p = { onMessage: hub(), onDisconnect: hub(), sent: [] as any[], postMessage: (m: any) => void p.sent.push(m) }
      ports.push(p)
      return p
    },
  },
  alarms: { create() {}, onAlarm: alarms },
}
let dropped = 0
const calls: any[] = []
let answer: Fn = async () => 'ok'
mock.module('../../extension/dispatch.js', () => ({ dropConnection: () => void dropped++, handle: (...a: any[]) => (calls.push(a), answer(...a)) }))
mock.module('../../extension/browser.js', () => ({ setBrowser: async () => {} }))
jest.useFakeTimers()
await import('../../extension/background.js')
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

test('请求连同截止时刻交给 handle，回复发回原连接', async () => {
  ports[0].onMessage.fire({ id: 1, method: 'computer', params: { a: 1 }, sessionId: 'S', expiresAt: 99 })
  await flush()
  expect(calls[0]).toEqual(['computer', { a: 1 }, 'S', 99])
  expect(ports[0].sent).toEqual([{ id: 1, result: 'ok' }])
})
test('断线：立即中止进行中的动作，1 秒后自己重连；旧请求的结果不会发到新连接上', async () => {
  let finish!: Fn
  answer = () => new Promise((r) => (finish = r))
  ports[0].onMessage.fire({ id: 7, method: 'read_page', params: {}, sessionId: 'S' })
  ports[0].onDisconnect.fire()
  expect(dropped).toBe(1)
  expect(ports).toHaveLength(1)
  jest.advanceTimersByTime(1000)
  expect(ports).toHaveLength(2)
  finish('late')
  await flush()
  expect(ports[1].sent).toEqual([])
})
test('一直连不上：重试几次后停下，交给看门狗；连上并收到消息后重新计数', async () => {
  for (const ms of [3000, 10000]) {
    ports.at(-1).onDisconnect.fire()
    jest.advanceTimersByTime(ms)
  }
  const n = ports.length
  expect(n).toBe(4)
  ports.at(-1).onDisconnect.fire()
  jest.advanceTimersByTime(60000)
  expect(ports).toHaveLength(n)
  alarms.fire({ name: 'watchdog' })
  expect(ports).toHaveLength(n + 1)
  ports.at(-1).onMessage.fire({ method: 'host_info', params: {} })
  ports.at(-1).onDisconnect.fire()
  jest.advanceTimersByTime(1000)
  expect(ports).toHaveLength(n + 2)
})
