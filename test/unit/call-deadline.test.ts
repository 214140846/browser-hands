// 整次调用的截止时刻管到页面里：用真的 frames.js 和 inject.js，其余依赖用替身
import { beforeEach, expect, mock, test } from 'bun:test'
import { makeFakes } from './fakes/dispatch-deps'

const f = makeFakes()
;(globalThis as any).chrome = f.chrome
for (const [file, m] of Object.entries(f.modules)) if (file !== 'frames.js') mock.module(`../../extension/${file}`, () => m)
let filled = 0
let wakeAfter = 0 // 页面被冻结，过这么久才醒；排着的脚本那时才跑
;(globalThis as any).window = { __jevScan: { formInput: () => (filled++, { output: 'filled' }), scan: () => ({ pageContent: 'root', viewport: { width: 1, height: 1 } }) } }
f.chrome.scripting = { executeScript: async ({ func, args = [] }: any) => { await Bun.sleep(wakeAfter); return [{ frameId: 0, result: func?.(...args) }] } }
const { handle } = (await import('../../extension/dispatch.js')) as any
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.code)

beforeEach(() => {
  f.reset()
  filled = wakeAfter = 0
})

test('填表：整次调用报了超时，页面才醒过来，不再填', async () => {
  wakeAfter = 300
  expect(await code(handle('form_input', { tabId: 100, ref: 'ref_1', value: 'v' }, 'S', Date.now() + 100))).toMatch(/^(call_timeout|page_loading)$/)
  await Bun.sleep(400)
  expect(filled).toBe(0)
})
test('填表：没超时就照常填', async () => {
  wakeAfter = 20
  expect(await code(handle('form_input', { tabId: 100, ref: 'ref_1', value: 'v' }, 'S', Date.now() + 5000))).toBe('ok')
  expect(filled).toBe(1)
})
test('点击一直没回话、超时之后：马上读同一个标签照样能读', async () => {
  f.over['input.click'] = () => new Promise(() => {}) // 那次点击的内部任务一直没结束
  expect(await code(handle('computer', { action: 'left_click', coordinate: [1, 2], tabId: 100 }, 'S', Date.now() + 100))).toBe('call_timeout')
  expect((await handle('read_page', { tabId: 100 }, 'S')).pageContent).toContain('root')
})
