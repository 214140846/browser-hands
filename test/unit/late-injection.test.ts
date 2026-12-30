// 会改页面的注入都要按整次调用剩下的时间算上限：调用已报超时后页面才醒来的，脚本自己发现迟到、什么都不做。
// 真的 page-tools / dom-input / frames / inject，看交给页面的 until 有没有超过调用的截止时刻
import { beforeEach, expect, mock, test } from 'bun:test'
import { makeFakes } from './fakes/page-tools-deps'

const f = makeFakes()
let untils: number[] = []
;(globalThis as any).chrome = {
  ...f.chrome,
  scripting: { executeScript: async ({ func, args = [] }: any) => {
    if (typeof args.at(-1) === 'number' && args.at(-1) > 1e12) untils.push(args.at(-1))
    return [{ frameId: 0, result: func ? { output: 'ok' } : undefined }]
  } },
}
mock.module('../../extension/debugger.js', () => f.debuggerModule)
mock.module('../../extension/screenshot.js', () => ({ ...f.screenshotModule, getImage: () => ({ base64: 'aGk=', format: 'png' }), toViewport: (_t: number, c: number[]) => c }))
mock.module('../../extension/sessions.js', () => ({ ...f.sessionsModule, resolveTabId: () => 7 }))
mock.module('../../extension/viewport.js', () => f.viewportModule)
const { setDeadline } = (await import('../../extension/inject.js')) as any
const P = (await import('../../extension/page-tools.js')) as any
const D = (await import('../../extension/dom-input.js')) as any

beforeEach(() => { untils = [] })

const sites: [string, (signal: AbortSignal) => Promise<unknown>][] = [
  ['传文件', (g) => P.fileUpload({ ref: 'ref_1', files: [{ data: 'aGk=', name: 'a.txt' }] }, {}, undefined, g)],
  ['传图到输入框', (g) => P.uploadImage({ ref: 'ref_1', imageId: 'x' }, {}, undefined, g)],
  ['拖图到坐标', (g) => P.uploadImage({ coordinate: [1, 2], imageId: 'x' }, {}, undefined, g)],
  ['模拟点击', (g) => D.domClick(7, 1, 2, 'left', 1, undefined, g)],
  ['模拟悬停', (g) => D.domHover(7, 1, 2, g)],
  ['模拟滚动', (g) => D.domWheel(7, 1, 2, 0, 100, g)],
  ['模拟输入', (g) => D.domText(7, 'hi', g)],
  ['模拟按键', (g) => D.domKey(7, 'Enter', g)],
]
test.each(sites)('%s：交给页面的截止时刻不晚于整次调用的', async (_name, run) => {
  const { signal } = new AbortController()
  const until = Date.now() + 1500
  setDeadline(signal, until)
  await run(signal)
  expect(untils.length).toBeGreaterThan(0)
  for (const u of untils) expect(u).toBeLessThanOrEqual(until + 50)
})
