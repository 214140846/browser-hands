import { afterEach, describe, expect, mock, test } from 'bun:test'

// 调试器和会话模块用替身：记下发出的 CDP 命令，手动投递 CDP 事件
type Fn = (...a: any[]) => any
const hub = () => {
  const subs: Fn[] = []
  return { addListener: (f: Fn) => void subs.push(f), fire: (...a: any[]) => subs.forEach((f) => f(...a)) }
}
const onDetach = hub()
const onRemoved = hub()
;(globalThis as any).chrome = { debugger: { onDetach }, tabs: { onRemoved } }

const cdpSubs: Fn[] = []
const sent: { tabId: number; method: string; params: any }[] = []
const users = new Map<number, number>()
const sessionClosedHooks: Fn[] = []
let onSend: Fn = async () => ({})
mock.module('../../extension/debugger.js', () => ({
  onDebuggerEvent: (h: Fn) => void cdpSubs.push(h),
  send: (tabId: number, method: string, params: any) => {
    sent.push({ tabId, method, params })
    return onSend(tabId, method, params)
  },
  withDebugger: async (tabId: number, fn: Fn) => {
    users.set(tabId, (users.get(tabId) ?? 0) + 1)
    try {
      return await fn()
    } finally {
      users.set(tabId, users.get(tabId)! - 1)
    }
  },
}))
mock.module('../../extension/sessions.js', () => ({ sessionClosedHooks }))
const mod = await import('../../extension/dialogs.js')
const { answerDialog, openDialogText, stopOnDialog } = mod as any

let tab = 0
const newTab = () => ++tab
const cdp = (t: number, method: string, params: any) => cdpSubs.forEach((h) => h(t, method, params))
const open = (t: number, message = 'Delete 3 orders?', type = 'confirm', extra: any = {}) =>
  cdp(t, 'Page.javascriptDialogOpening', { url: 'https://shop.example.com/orders', message, type, hasBrowserHandler: true, ...extra })
const closed = (t: number, result: boolean) => cdp(t, 'Page.javascriptDialogClosed', { result, userInput: '' })
const idOf = (text: string) => /dialogId: (\S+)\./.exec(text)![1]
const openId = (t: number) => idOf(openDialogText(t))
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('expected rejection') }, (e) => e)
const never = () => new Promise<never>(() => {})
const tick = () => new Promise((r) => setTimeout(r, 0))
const opts = (o: any = {}) => ({ abort: () => {}, ...o })

afterEach(() => {
  onRemoved.fire(tab)
  sent.length = 0
  onSend = async () => ({})
})

test('恰好三个导出', () => {
  expect(Object.keys(mod).sort()).toEqual(['answerDialog', 'openDialogText', 'stopOnDialog'])
})

describe('记账', () => {
  test('弹窗说明含类型、编号、带引号的页面文字和来源', () => {
    const t = newTab()
    expect(openDialogText(t)).toBeUndefined()
    open(t, 'line "one"\nline two')
    const s = openDialogText(t)
    expect(s).toContain('confirm')
    expect(s).toContain(JSON.stringify('line "one"\nline two'))
    expect(s).toContain('shop.example.com')
  })
  test('prompt 的说明含默认值；超长文字截断并写明总长', () => {
    const t = newTab()
    open(t, 'x'.repeat(5000), 'prompt', { defaultPrompt: 'preset-1' })
    expect(openDialogText(t)).toContain('"preset-1"')
    expect(openDialogText(t)).toContain('5000')
    expect(openDialogText(t).length).toBeLessThan(2600)
  })
  test('每个弹窗的编号都不同，哪怕文字一样', () => {
    const t = newTab()
    open(t)
    const a = openId(t)
    closed(t, false)
    open(t)
    expect(openId(t)).not.toBe(a)
  })
  test('beforeunload 归导航模块，这里不记也不拦', async () => {
    const t = newTab()
    open(t, '', 'beforeunload')
    expect(openDialogText(t)).toBeUndefined()
    expect(await stopOnDialog(t, async () => 'ran', opts())).toBe('ran')
  })
  test('弹窗开着期间一直占住调试器，关掉后放开', async () => {
    const t = newTab()
    open(t)
    expect(users.get(t)).toBe(1)
    closed(t, true)
    await tick()
    expect(users.get(t)).toBe(0)
  })
  test.each([
    ['调试器断开', (t: number) => onDetach.fire({ tabId: t })],
    ['标签关闭', (t: number) => onRemoved.fire(t)],
    ['会话关闭', (t: number) => sessionClosedHooks.forEach((h) => h([t]))],
    ['弹窗关闭', (t: number) => closed(t, true)],
  ])('%s → 不再算开着', async (_n, end) => {
    const t = newTab()
    open(t)
    end(t)
    expect(openDialogText(t)).toBeUndefined()
    expect(await stopOnDialog(t, async () => 'ran', opts())).toBe('ran')
  })
  test('别的标签的弹窗互不影响', async () => {
    const [a, b] = [newTab(), newTab()]
    open(a)
    expect(await stopOnDialog(b, async () => 'ran', opts())).toBe('ran')
    onRemoved.fire(a)
  })
})

describe('stopOnDialog', () => {
  test('没有弹窗：结果和错误原样透传，不中止', async () => {
    const t = newTab()
    let aborted = 0
    const o = opts({ abort: () => aborted++ })
    const out = {}
    expect(await stopOnDialog(t, async () => out, o)).toBe(out)
    const boom = new Error('x')
    expect(await caught(stopOnDialog(t, async () => { throw boom }, o))).toBe(boom)
    expect(aborted).toBe(0)
  })
  test('已有弹窗：dialog_blocking，动作没有执行，带文字和编号', async () => {
    const t = newTab()
    open(t)
    let ran = false
    const e = await caught(stopOnDialog(t, async () => (ran = true), opts()))
    expect(e.code).toBe('dialog_blocking')
    expect(e.message).toContain('Delete 3 orders?')
    expect(e.message).toContain(openId(t))
    expect(ran).toBe(false)
  })
  test('动作卡在弹窗上：同步中止，立刻返回文字，不等动作超时，不自动应答', async () => {
    const t = newTab()
    let aborted = 0
    const began = Date.now()
    const p = caught(stopOnDialog(t, never, opts({ abort: () => aborted++ })))
    open(t)
    expect(aborted).toBe(1)
    const e = await p
    expect(Date.now() - began).toBeLessThan(1000)
    expect(e.code).toBe('dialog_opened')
    expect(e.message).toContain('Delete 3 orders?')
    expect(e.message).toContain(openId(t))
    expect(sent).toEqual([])
  })
  test.each([
    ['成功', async () => 'fine'],
    ['失败', async () => { throw new Error('page broke') }],
  ])('动作随即%s：仍然报弹窗，不丢掉它', async (_n, end) => {
    const t = newTab()
    const e = await caught(stopOnDialog(t, async () => { open(t); return end() }, opts()))
    expect(e.code).toBe('dialog_opened')
  })
  test('浏览器当场关掉弹窗：dialog_closed，说明不是代理应答的', async () => {
    const t = newTab()
    const p = caught(stopOnDialog(t, never, opts()))
    open(t)
    closed(t, false)
    const e = await p
    expect(e.code).toBe('dialog_closed')
    expect(e.message).toContain('Delete 3 orders?')
    expect(e.message).toContain('dismissed')
    expect(sent).toEqual([])
  })
  test('第一个被关掉、第二个开着：两个的文字都在，编号给第二个', async () => {
    const t = newTab()
    const p = caught(stopOnDialog(t, never, opts()))
    open(t, 'first')
    closed(t, true)
    open(t, 'second')
    const e = await p
    expect(e.code).toBe('dialog_opened')
    expect(e.message).toContain('first')
    expect(e.message).toContain('second')
    expect(e.message).toContain(openId(t))
  })
  test('attach：执行期间占住调试器；不给就不碰', async () => {
    const t = newTab()
    await stopOnDialog(t, async () => expect(users.get(t)).toBe(1), opts({ attach: true }))
    expect(users.get(t)).toBe(0)
    const u = newTab()
    await stopOnDialog(u, async () => {}, opts())
    expect(users.has(u)).toBe(false)
  })
})

describe('answerDialog：误点确定的防线', () => {
  test('出现、打断、再次拦下：全程不发任何应答', async () => {
    const t = newTab()
    const p = caught(stopOnDialog(t, never, opts()))
    open(t)
    await p
    await caught(stopOnDialog(t, never, opts()))
    expect(sent).toEqual([])
  })
  test.each([[undefined], [null], ['true'], [1], ['']])('accept 为 %p：拒绝，不应答', async (accept) => {
    const t = newTab()
    open(t)
    const e = await caught(answerDialog(t, { dialogId: openId(t), accept }))
    expect(e.code).toBe('invalid_params')
    expect(sent).toEqual([])
  })
  test('没给编号：拒绝，不应答', async () => {
    const t = newTab()
    open(t)
    expect((await caught(answerDialog(t, { accept: true }))).code).toBe('invalid_params')
    expect(sent).toEqual([])
  })
  test('旧编号对上新弹窗：dialog_changed，不应答，带新弹窗的文字和编号', async () => {
    const t = newTab()
    open(t, 'Save draft?')
    const old = openId(t)
    closed(t, true)
    open(t, 'Delete account?')
    const e = await caught(answerDialog(t, { dialogId: old, accept: true }))
    expect(e.code).toBe('dialog_changed')
    expect(e.message).toContain('Delete account?')
    expect(e.message).toContain(openId(t))
    expect(sent).toEqual([])
    expect(openDialogText(t)).toBeDefined()
  })
  test('别的标签的编号不管用', async () => {
    const [a, b] = [newTab(), newTab()]
    open(a)
    open(b)
    expect((await caught(answerDialog(b, { dialogId: openId(a), accept: true }))).code).toBe('dialog_changed')
    expect(sent).toEqual([])
    onRemoved.fire(a)
  })
  test('已被用户关掉：dialog_not_open，说明当时的结果，不应答', async () => {
    const t = newTab()
    open(t)
    const id = openId(t)
    closed(t, false)
    const e = await caught(answerDialog(t, { dialogId: id, accept: true }))
    expect(e.code).toBe('dialog_not_open')
    expect(e.message).toContain('dismissed')
    expect(sent).toEqual([])
  })
  test('两次并发应答：只发一次命令', async () => {
    const t = newTab()
    open(t)
    const id = openId(t)
    let release!: Fn
    onSend = () => new Promise((r) => (release = r))
    const a = answerDialog(t, { dialogId: id, accept: false })
    const e = await caught(answerDialog(t, { dialogId: id, accept: true }))
    expect(e.code).toBe('dialog_not_open')
    release({})
    await a
    expect(sent.map((s) => s.params)).toEqual([{ accept: false }])
  })
  test('confirm / alert 带 promptText，或取消时带 promptText：拒绝，不应答', async () => {
    const t = newTab()
    open(t)
    expect((await caught(answerDialog(t, { dialogId: openId(t), accept: true, promptText: 'x' }))).code).toBe('invalid_params')
    open(t, 'Name?', 'prompt')
    expect((await caught(answerDialog(t, { dialogId: openId(t), accept: false, promptText: 'x' }))).code).toBe('invalid_params')
    expect(sent).toEqual([])
  })
})

describe('answerDialog：应答', () => {
  test.each([[true], [false]])('accept: %p 原样发给浏览器，之后可以继续操作', async (accept) => {
    const t = newTab()
    open(t)
    const r = await answerDialog(t, { dialogId: openId(t), accept })
    expect(sent).toEqual([{ tabId: t, method: 'Page.handleJavaScriptDialog', params: { accept } }])
    expect(r.output).toContain('Delete 3 orders?')
    expect(await stopOnDialog(t, async () => 'ran', opts())).toBe('ran')
  })
  test.each([
    ['给了文字', { promptText: 'Ada' }, 'Ada'],
    ['给了空串', { promptText: '' }, ''],
    ['没给，用默认值', {}, 'preset'],
  ])('prompt：%s', async (_n, extra, want) => {
    const t = newTab()
    open(t, 'Name?', 'prompt', { defaultPrompt: 'preset' })
    await answerDialog(t, { dialogId: openId(t), accept: true, ...extra })
    expect(sent[0].params).toEqual({ accept: true, promptText: want })
  })
  test('取消 prompt 不带文字', async () => {
    const t = newTab()
    open(t, 'Name?', 'prompt', { defaultPrompt: 'preset' })
    await answerDialog(t, { dialogId: openId(t), accept: false })
    expect(sent[0].params).toEqual({ accept: false })
  })
  test('应答后页面接着弹下一个：带回它的文字和编号，不替它应答', async () => {
    const t = newTab()
    open(t)
    onSend = async () => {
      closed(t, true)
      setTimeout(() => open(t, 'Really delete?'), 20)
    }
    const r = await answerDialog(t, { dialogId: openId(t), accept: true })
    expect(r.output).toContain('Really delete?')
    expect(r.output).toContain(openId(t))
    expect(sent).toHaveLength(1)
  })
  test('Chrome 说没有弹窗：dialog_not_open，并解除拦截', async () => {
    const t = newTab()
    open(t)
    onSend = async () => { throw new Error('{"code":-32602,"message":"No dialog is showing"}') }
    expect((await caught(answerDialog(t, { dialogId: openId(t), accept: true }))).code).toBe('dialog_not_open')
    expect(openDialogText(t)).toBeUndefined()
  })
  test('其他失败：原样透传，弹窗仍开着，可以再答', async () => {
    const t = newTab()
    open(t)
    const boom = new Error('socket')
    onSend = async () => { throw boom }
    expect(await caught(answerDialog(t, { dialogId: openId(t), accept: true }))).toBe(boom)
    onSend = async () => ({})
    await answerDialog(t, { dialogId: openId(t), accept: false })
    expect(sent.map((s) => s.params.accept)).toEqual([true, false])
  })
})
