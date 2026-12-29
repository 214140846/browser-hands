// frames 单测：locateRef 对「没有可见区域」的处理；iframe 一直不应答时只读主页面。假 chrome.scripting 直接返回页内结果。
import { beforeEach, expect, setSystemTime, test } from 'bun:test'

let located: any
let onScript: ((d: any) => any) | undefined
;(globalThis as any).chrome = { scripting: { executeScript: async (d: any) => (onScript ? onScript(d) : [{ frameId: 0, result: located }]) } }
const { callOnRef, locateRef, scanAll } = (await import('../../extension/frames.js')) as any

beforeEach(() => { onScript = undefined; located = { success: true, coordinates: [10, 20] } })

test('有可见区域：返回坐标', async () => {
  expect(await locateRef(1, 'ref_1')).toEqual([10, 20])
})
test('没有可见区域：报 element_not_visible，message 含编号，不给出坐标', async () => {
  located = { success: true, coordinates: [0, 0], invisible: true }
  const e = await locateRef(1, 'ref_7').then(() => undefined, (x: any) => x)
  expect(e.code).toBe('element_not_visible')
  expect(e.message).toContain('ref_7')
})
test('scrollOnly：没有可见区域也不报错', async () => {
  located = { success: true, coordinates: [0, 0], invisible: true }
  expect(await locateRef(1, 'ref_7', { scrollOnly: true })).toEqual([0, 0])
})
test('编号失效：scrollOnly 也照报 ref_stale', async () => {
  located = { success: false, errorCode: 'ref_stale', error: 'gone' }
  const e = await locateRef(1, 'ref_7', { scrollOnly: true }).then(() => undefined, (x: any) => x)
  expect(e.code).toBe('ref_stale')
})
test('有个 iframe 一直不应答：只返回主页面，并标明不完整', async () => {
  onScript = (d) => (d.target.allFrames ? new Promise(() => {}) : [{ frameId: 0, result: { pageContent: 'main' } }])
  const t = Date.now()
  expect(await scanAll(1, [{}])).toEqual([{ frameId: 0, result: { pageContent: 'main' }, partial: true }])
  expect(Date.now() - t).toBeLessThan(10000)
}, 12000)
test.each([['一个结果都没有', []], ['只有 iframe 的', [{ frameId: 3, result: { pageContent: 'ad' } }]]])('整页扫描里没有主页面的结果（%s）：单独再问主页面', async (_n, got) => {
  onScript = (d) => (d.target.allFrames ? got : [{ frameId: 0, result: { pageContent: 'main' } }])
  expect(await scanAll(1, [{}])).toEqual([{ frameId: 0, result: { pageContent: 'main' }, partial: true }])
})
test('主页面怎么问都没有结果：报有名字的错，不返回空列表', async () => {
  onScript = () => []
  expect((await scanAll(1, [{}]).then(() => undefined, (x: any) => x))?.code).toBe('injected_script_failed')
})
test('脚本排队很久才被执行（页面刚解冻，扩展早已放弃等待）：不再去改页面', async () => {
  let filled = 0
  ;(globalThis as any).window = { __jevScan: { formInput: () => (filled++, { output: 'filled' }) } }
  let script: any
  onScript = (d) => ((script = d), [{ frameId: 0, result: d.func(...d.args) }])
  expect(await callOnRef(1, 'ref_1', 'formInput', ['v'])).toEqual({ output: 'filled' })
  setSystemTime(new Date(Date.now() + 60000))
  expect(script.func(...script.args)).toBeNull()
  setSystemTime()
  expect(filled).toBe(1)
})
