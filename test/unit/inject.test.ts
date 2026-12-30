// inject 单测：假 chrome.scripting 模拟「标签被冻结」—— 注入的脚本排着队不执行，也不报错，唤醒后才一起跑完
import { beforeEach, expect, test } from 'bun:test'

const queue: (() => void)[] = []
let frozen = false
let sent = 0
;(globalThis as any).chrome = {
  scripting: {
    executeScript: (d: any) =>
      new Promise((resolve) => {
        sent++
        const run = () => resolve([{ frameId: 0, result: d.func?.(...(d.args ?? [])) }])
        frozen ? queue.push(run) : run()
      }),
  },
}
const { inject, setWaker } = (await import('../../extension/inject.js')) as any
const thaw = () => { frozen = false; for (const f of queue.splice(0)) f() }
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('expected rejection') }, (e) => e)
let woken: number[] = []

beforeEach(() => {
  queue.length = 0
  frozen = false
  sent = 0
  woken = []
  setWaker((_t: number, finish: () => unknown) => finish())
})

test('页面正常：直接给结果，不去唤醒', async () => {
  setWaker((t: number, finish: () => unknown) => (woken.push(t), finish()))
  expect(await inject({ target: { tabId: 5 }, func: (a: number) => a + 1, args: [1] })).toEqual([{ frameId: 0, result: 2 }])
  expect(woken).toEqual([])
})
test('标签冻结：唤醒后拿到同一次注入的结果，不重发', async () => {
  frozen = true
  setWaker((t: number, finish: () => unknown) => (woken.push(t), thaw(), finish()))
  expect(await inject({ target: { tabId: 5 }, func: () => 'done' })).toEqual([{ frameId: 0, result: 'done' }])
  expect(woken).toEqual([5])
  expect(sent).toBe(1)
}, 4000)
test('一直不回：到时以 page_loading 失败，不会一直等', async () => {
  frozen = true
  const t = Date.now()
  const e = await caught(inject({ target: { tabId: 5 }, func: () => 1 }, 300))
  expect(e.code).toBe('page_loading')
  expect(e.message).toContain('300ms')
  expect(Date.now() - t).toBeLessThan(1000)
})
test('放弃等待后标签才解冻：迟到的脚本看得出自己过期了，不产生副作用', async () => {
  frozen = true
  let clicked = 0
  await caught(inject({ target: { tabId: 5 }, func: (until: number) => { if (Date.now() <= until) clicked++ }, args: (until: number) => [until] }, 100))
  await Bun.sleep(20)
  thaw()
  expect(clicked).toBe(0)
})
test('mayWake: false：只等，不唤醒（唤醒会挂上调试器，而顺带的提示不许挂）', async () => {
  frozen = true
  setWaker((t: number, finish: () => unknown) => (woken.push(t), finish()))
  expect((await caught(inject({ target: { tabId: 5 }, func: () => 1 }, 1700, { mayWake: false }))).code).toBe('page_loading')
  expect(woken).toEqual([])
}, 4000)
