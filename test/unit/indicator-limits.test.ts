// indicator 的后台一侧：指示器画不出来（页面还在加载、标签被冻结）时，绝不拖住动作
import { expect, mock, test } from 'bun:test'
const scripts: any[] = []
let answer: (d: any) => Promise<any> = async () => [{ result: true }]
;(globalThis as any).chrome = {
  runtime: { id: 'x', onMessage: { addListener() {} } },
  tabs: { onUpdated: { addListener() {} } },
  scripting: { executeScript: (d: any) => (scripts.push(d), answer(d)) },
}
mock.module('../../extension/sessions.js', () => ({ listSessions: async () => [] }))
const { abortCalls, trackCall, withIndicatorHidden } = (await import('../../extension/indicator.js')) as any

test('注入不等页面加载完成（默认会等，加载不完的页面上就永不返回）', async () => {
  const call = trackCall('S', 1)
  await withIndicatorHidden(1, async () => 1)
  call.done()
  expect(scripts.length).toBeGreaterThan(0)
  for (const s of scripts) expect(s.injectImmediately).toBe(true)
})
test('页面不应答：动作照常执行并返回结果', async () => {
  answer = () => new Promise(() => {})
  const call = trackCall('S', 2)
  const t = Date.now()
  expect(await withIndicatorHidden(2, async () => 'clicked')).toBe('clicked')
  expect(Date.now() - t).toBeLessThan(3500)
  call.done()
}, 6000)
test('abortCalls：只中止指定会话；不给会话时全部中止', () => {
  const [a, b] = [trackCall('A'), trackCall('B')]
  abortCalls('A')
  expect([a.signal.aborted, b.signal.aborted]).toEqual([true, false])
  abortCalls()
  expect(b.signal.aborted).toBe(true)
  a.done(); b.done()
})
