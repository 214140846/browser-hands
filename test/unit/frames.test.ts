// frames 单测：只覆盖 locateRef 对「没有可见区域」的处理。假 chrome.scripting 直接返回页内 locate 的结果。
import { beforeEach, expect, test } from 'bun:test'

let located: any
;(globalThis as any).chrome = { scripting: { executeScript: async () => [{ frameId: 0, result: located }] } }
const { locateRef } = (await import('../../extension/frames.js')) as any

beforeEach(() => { located = { success: true, coordinates: [10, 20] } })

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
