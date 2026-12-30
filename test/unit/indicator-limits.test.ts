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
const { trackCall, withIndicatorHidden } = (await import('../../extension/indicator.js')) as any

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
test('隐藏命令迟到才生效：之后照样恢复，Stop 按钮不会一直不见', async () => {
  const ops: string[] = []
  answer = async (d: any) => { const op = d.args?.[0]; if (op === 'suppress') await Bun.sleep(1700); ops.push(op); return [{ result: true }] }
  const call = trackCall('S', 3)
  await Bun.sleep(10)
  ops.length = 0
  await withIndicatorHidden(3, async () => {})
  await Bun.sleep(400)
  expect(ops).toContain('suppress')
  expect(ops).toContain('restore')
  call.done()
}, 6000)
test('页面里没有指示器：不多发一次恢复', async () => {
  const ops: string[] = []
  answer = async (d: any) => (ops.push(d.args?.[0]), [{ result: null }])
  const call = trackCall('S', 4)
  await Bun.sleep(10)
  ops.length = 0
  await withIndicatorHidden(4, async () => {})
  expect(ops).toEqual(['suppress'])
  call.done()
})
