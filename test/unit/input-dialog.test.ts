// input 与真弹窗：真 Chromium 里弹窗打断鼠标操作后，松开不能触发目标元素，鼠标也不能停在按下状态。
// 假调试器证明不了这一点（哪些事件会触发 click 由浏览器决定），所以把 send 接到真页面的 CDP 会话上。
import { afterAll, beforeAll, describe, expect, mock, setDefaultTimeout, test } from 'bun:test'
import { chromium, type Browser, type CDPSession, type Frame, type Page } from 'playwright'

setDefaultTimeout(30_000)
let cdp: CDPSession
let domFrame: Frame
let setMode: (mode: string) => void
;(globalThis as any).chrome = {
  storage: { local: { get: async () => ({}) }, onChanged: { addListener: (f: any) => (setMode = (newValue) => f({ clickMode: { newValue } }, 'local')) } },
  scripting: { executeScript: async ({ func, args }: any) => [{ result: await domFrame.evaluate(`(${func})(...${JSON.stringify(args)})`) }] },
  runtime: { getPlatformInfo: async () => ({ os: 'linux' }) },
}
mock.module('../../extension/debugger.js', () => ({ send: (_tab: number, method: any, params: any) => cdp.send(method, params) }))
const { click, drag } = await import('../../extension/input.js')

let browser: Browser
beforeAll(async () => void (browser = await chromium.launch({ args: ['--site-per-process'] })))
afterAll(() => browser?.close())

const HTML = `<body style="margin:0"><input id="first" style="position:absolute;top:150px">
<div id="card" style="padding:40px"><button id="pay">Pay</button> <button id="cap">Capture</button> <a id="link" href="#gone">Link</a></div>
<script>
  log = []
  const note = (name) => () => log.push(name)
  for (const el of [card, pay, cap, link]) for (const t of ['mouseup', 'click', 'auxclick']) el.addEventListener(t, note(t + '@' + el.id))
  const ask = () => { if (window.armed) { armed = false; log.push('answer=' + confirm('Sure?')) } }
  for (const el of [pay, cap, link]) el.addEventListener('mousedown', ask)
  cap.addEventListener('pointerdown', (e) => cap.setPointerCapture(e.pointerId))
  first.addEventListener('blur', ask)
</script>`

// 打开页面并接好 CDP；弹窗一出现就中止信号（与 stopOnDialog 相同），waitMs 后点 Cancel
async function setup(framed: boolean, waitMs = 0) {
  const page = await browser.newPage()
  page.on('dialog', () => {}) // 不让 Playwright 自动应答
  await page.route('http://*.test/**', (r) => r.fulfill({
    contentType: 'text/html',
    body: r.request().url().includes('outer') ? '<body style="margin:0"><iframe src="http://b.test/" style="margin:50px;width:500px;height:300px"></iframe>' : HTML,
  }))
  await page.goto(framed ? 'http://a.test/outer' : 'http://a.test/', { waitUntil: 'load' })
  const frame = framed ? page.frames()[1] : page.mainFrame()
  await frame.waitForFunction('window.log')
  cdp = await page.context().newCDPSession(page)
  await cdp.send('Page.enable')
  const ac = new AbortController()
  cdp.once('Page.javascriptDialogOpening', () => {
    ac.abort()
    setTimeout(() => cdp.send('Page.handleJavaScriptDialog', { accept: false }), waitMs)
  })
  return { page, frame, signal: ac.signal }
}
const at = async (frame: Frame, id: string): Promise<[number, number]> => {
  const b = (await frame.locator('#' + id).boundingBox())!
  return [b.x + b.width / 2, b.y + b.height / 2]
}
const codeOf = (p: Promise<unknown>) => p.then(() => 'done', (e) => e.code)

// 目标和它的容器都没收到松开与点击；鼠标没停在按下状态；下一次正常点击有效
async function expectUntouched(page: Page, frame: Frame) {
  expect(await frame.evaluate('log.splice(0)')).toEqual(['answer=false'])
  expect(await frame.evaluate("document.querySelectorAll('button:active, a:active').length")).toBe(0)
  expect(await frame.evaluate('location.hash')).toBe('')
  await click(1, ...(await at(frame, 'pay')))
  expect(await frame.evaluate('log')).toEqual(['mouseup@pay', 'mouseup@card', 'click@pay', 'click@card'])
  await page.close()
}

describe('弹窗打断鼠标操作', () => {
  test.each([
    ['按钮', 'pay', 'left', false],
    ['按钮（右键）', 'pay', 'right', false],
    ['链接', 'link', 'left', false],
    ['捕获了指针的元素', 'cap', 'left', false],
    ['跨站 iframe 里的按钮', 'pay', 'left', true],
  ])('按下时弹窗：%s', async (_name, id, button, framed) => {
    const { page, frame, signal } = await setup(framed)
    await frame.evaluate('void (armed = true)')
    expect(await codeOf(click(1, ...(await at(frame, id)), button, 2, 0, undefined, signal))).toBe('stopped')
    await expectUntouched(page, frame)
  })

  test('失焦时弹窗', async () => {
    const { page, frame, signal } = await setup(false)
    await frame.focus('#first')
    await frame.evaluate('void (armed = true)')
    expect(await codeOf(click(1, ...(await at(frame, 'pay')), 'left', 1, 0, undefined, signal))).toBe('stopped')
    await expectUntouched(page, frame)
  })

  test.each(['press', 'blur'])('页面内模拟点击时弹窗（%s）', async (kind) => {
    const { page, frame, signal } = await setup(false)
    domFrame = frame
    if (kind === 'blur') await frame.focus('#first')
    await frame.evaluate('void (armed = true)')
    setMode('dom')
    try {
      expect(await codeOf(click(1, ...(await at(frame, 'pay')), 'left', 2, 0, undefined, signal))).toBe('stopped')
      await expectUntouched(page, frame)
    } finally {
      setMode('debugger')
    }
  })

  test.each(['pay', 'link'])('拖拽起点按下时弹窗：%s', async (id) => {
    const { page, frame, signal } = await setup(false)
    await frame.evaluate('void (armed = true)')
    const [x, y] = await at(frame, id)
    expect(await codeOf(drag(1, [x, y], [x + 60, y], signal))).toBe('stopped')
    await expectUntouched(page, frame)
  })

  test('拖到一半被 Stop：不在半路放下，也不算点击', async () => {
    const { page, frame } = await setup(false)
    await frame.evaluate("for (const t of ['dragstart', 'drop', 'dragend']) document.addEventListener(t, () => log.push(t)); document.addEventListener('dragover', (e) => e.preventDefault())")
    const ac = new AbortController()
    const real = cdp.send.bind(cdp)
    let moves = 0
    ;(cdp as any).send = (method: any, params: any) => (params?.type === 'mouseMoved' && ++moves === 3 && ac.abort(), real(method, params))
    const [x, y] = await at(frame, 'link')
    expect(await codeOf(drag(1, [x, y], [x + 200, y + 100], ac.signal))).toBe('stopped')
    expect(await frame.evaluate('log')).toEqual(['dragstart', 'dragend'])
    expect(await frame.evaluate('location.hash')).toBe('')
    await page.close()
  })

  test.each([false, true])('按下命令先超时、弹窗很晚才应答：应答后才松开（跨站 iframe：%p）', async (framed) => {
    const { page, frame, signal } = await setup(framed, 600)
    await frame.evaluate('void (armed = true)')
    const realTimer = globalThis.setTimeout
    globalThis.setTimeout = ((f: any, ms: number, ...a: any[]) => realTimer(f, ms === 30000 ? 200 : ms, ...a)) as any // 30 秒上限缩成 200 毫秒
    expect(await codeOf(click(1, ...(await at(frame, 'pay')), 'left', 1, 0, undefined, signal).finally(() => (globalThis.setTimeout = realTimer)))).toBe('cdp_timeout')
    await expectUntouched(page, frame)
  })
})
