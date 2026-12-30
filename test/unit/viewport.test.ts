import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { installClock, makeDebuggerChrome } from './fakes/debugger-chrome'

// 用真的 debugger.js 配假 chrome：断开、重挂、空闲计时正是本模块要对付的情形，不拿替身糊过去
const clock = installClock()
const fake = makeDebuggerChrome()
const page = { zoom: 1, stuck: false, frozen: false, meta: true }
const zoomSubs: any[] = []
fake.api.tabs.getZoom = async () => page.zoom
fake.api.tabs.onZoomChange = { addListener: (f: any) => zoomSubs.push(f) }
// 假渲染进程：每个标签记住当前模拟；断开调试器即丢失（与 Chrome 一致）
const metrics = new Map<number, any>()
const REAL = { innerWidth: 1305, innerHeight: 796 }
const rawSend = fake.api.debugger.sendCommand
fake.api.debugger.sendCommand = (t: any, method: string, params: any, cb: any) =>
  rawSend(t, method, params, (r: any) => {
    if (method === 'Emulation.setDeviceMetricsOverride') metrics.set(t.tabId, params)
    if (method === 'Emulation.clearDeviceMetricsOverride') metrics.delete(t.tabId)
    if (method !== 'Runtime.evaluate') return cb(r)
    if (page.frozen) return
    const m = page.stuck ? undefined : metrics.get(t.tabId)
    const size = m ? { innerWidth: Math.floor(m.width / page.zoom), innerHeight: Math.floor(m.height / page.zoom) } : REAL
    cb({ result: { value: { ...size, narrow: size.innerWidth <= 768, coarse: !!m, viewportMeta: page.meta, blank: false } } })
  })
const rawDetach = fake.api.debugger.detach
fake.api.debugger.detach = (t: any, cb: any) => (metrics.delete(t.tabId), rawDetach(t, cb))
;(globalThis as any).chrome = fake.api
mock.module('../../extension/sessions.js', () => fake.sessionsModule)
const woken: number[] = []
mock.module('../../extension/background-tab.js', () => ({ wakeHidden: async (t: number) => void woken.push(t) }))
const { emulateViewport, clearViewport, withViewport } = await import('../../extension/viewport.js')
const { isAttached, holdDebugger, releaseDebugger, withDebugger } = await import('../../extension/debugger.js')

afterAll(() => clock.restore())
beforeEach(() => {
  Object.assign(page, { zoom: 1, stuck: false, frozen: false, meta: true })
  woken.length = 0
})
let seq = 100
const tab = () => (fake.addTab(++seq, 'https://example.com/'), seq)
const sent = (t: number, method: string) => fake.commands.filter((c: any) => c.tabId === t && c.method === method)
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('expected rejection') }, (e) => e)
// 失败路径会等计时器：边推进假时钟边等结局
async function drive<T>(p: Promise<T>, ms: number) {
  p.catch(() => {})
  await clock.advance(ms)
  return p
}

describe('emulateViewport', () => {
  test('返回页面实测值；命令带宽高、不开 mobile、开触摸', async () => {
    const t = tab()
    expect(await emulateViewport(t, 375, 812)).toMatchObject({ innerWidth: 375, innerHeight: 812, narrow: true, coarse: true })
    expect(sent(t, 'Emulation.setDeviceMetricsOverride').at(-1).params).toEqual({ width: 375, height: 812, deviceScaleFactor: 0, mobile: false })
    expect(sent(t, 'Emulation.setTouchEmulationEnabled').at(-1).params.enabled).toBe(true)
  })
  test('查缩放时浏览器没回话：如实报没回话，不当成 100% 去发错误的尺寸', async () => {
    const t = tab()
    const getZoom = fake.api.tabs.getZoom
    fake.api.tabs.getZoom = () => new Promise(() => {})
    try {
      expect((await caught(drive(emulateViewport(t, 375, 812), 10000))).code).toBe('browser_timeout')
    } finally {
      fake.api.tabs.getZoom = getZoom
    }
    expect(sent(t, 'Emulation.setDeviceMetricsOverride')).toEqual([])
  })
  test('页面缩放 110%：换算后 innerWidth 仍是 375', async () => {
    page.zoom = 1.1
    const t = tab()
    expect((await emulateViewport(t, 375, 812)).innerWidth).toBe(375)
    expect(metrics.get(t).width).toBe(413)
  })
  test('改尺寸：以新尺寸为准', async () => {
    const t = tab()
    await emulateViewport(t, 375, 812)
    expect((await emulateViewport(t, 768, 1024)).innerWidth).toBe(768)
  })
  test('尺寸没生效：唤醒隐藏标签后仍不对 → viewport_not_applied，含实测宽度，模拟撤销且调试器断开', async () => {
    page.stuck = true
    const t = tab()
    const e = await caught(drive(emulateViewport(t, 375, 812), 5000))
    expect(e.code).toBe('viewport_not_applied')
    expect(e.message).toContain('1305x796')
    expect(woken).toEqual([t])
    expect(isAttached(t)).toBe(false)
    expect(await withViewport(t, async () => 'plain')).toBe('plain')
    expect(isAttached(t)).toBe(false)
  })
  test('页面不回应：不能当作成功', async () => {
    page.frozen = true
    const t = tab()
    expect((await caught(drive(emulateViewport(t, 375, 812), 10000))).code).toBe('viewport_not_applied')
  })
  test('确认期间被中止（弹窗、Stop）：保留模拟；下一次调用先确认尺寸再执行', async () => {
    page.frozen = true
    const t = tab()
    const ac = new AbortController()
    const p = emulateViewport(t, 375, 812, ac.signal)
    ac.abort()
    expect((await caught(drive(p, 10000))).code).toBe('viewport_not_applied')
    expect(metrics.get(t)?.width).toBe(375)
    page.frozen = false
    const n = sent(t, 'Runtime.evaluate').length
    expect(await withViewport(t, async () => metrics.get(t)?.width)).toBe(375)
    expect(sent(t, 'Runtime.evaluate').length).toBeGreaterThan(n)
  })
  test('确认期间被中止，之后尺寸仍不对：下一次调用报 viewport_lost，不执行', async () => {
    page.frozen = true
    const t = tab()
    const ac = new AbortController()
    ac.abort()
    await caught(drive(emulateViewport(t, 375, 812, ac.signal), 10000))
    Object.assign(page, { frozen: false, stuck: true })
    let ran = false
    const e = await caught(drive(withViewport(t, async () => void (ran = true)), 5000))
    expect(e.code).toBe('viewport_lost')
    expect(e.message).toContain('resize_window')
    expect(ran).toBe(false)
  })
  test('挂不上调试器：原错误透传，不留状态', async () => {
    const t = tab()
    fake.planAttach(t, { error: 'Cannot attach to this target.' })
    expect((await caught(emulateViewport(t, 375, 812))).code).toBe('debugger_attach_failed')
    expect(await clearViewport(t)).toBe(false)
  })
})

describe('withViewport', () => {
  test('没开模拟：直接执行，不挂调试器', async () => {
    const t = tab()
    expect(await withViewport(t, async () => 7)).toBe(7)
    expect(isAttached(t)).toBe(false)
  })
  test('空闲 60 秒断开（横幅消失）后，下一次调用先恢复模拟再执行', async () => {
    const t = tab()
    await emulateViewport(t, 375, 812)
    await clock.advance(60000)
    expect(isAttached(t)).toBe(false)
    expect(metrics.has(t)).toBe(false)
    expect(await withViewport(t, async () => metrics.get(t)?.width)).toBe(375)
  })
  test('一直挂着时不重发命令', async () => {
    const t = tab()
    await emulateViewport(t, 375, 812)
    const n = sent(t, 'Emulation.setDeviceMetricsOverride').length
    await withViewport(t, async () => {})
    expect(sent(t, 'Emulation.setDeviceMetricsOverride')).toHaveLength(n)
  })
  test('恢复不了：viewport_lost，不执行；之后的调用照常', async () => {
    const t = tab()
    await emulateViewport(t, 375, 812)
    fake.fireDetach(t)
    metrics.delete(t)
    page.stuck = true
    let ran = false
    const e = await caught(drive(withViewport(t, async () => void (ran = true)), 5000))
    expect(e.code).toBe('viewport_lost')
    expect(ran).toBe(false)
    await withViewport(t, async () => void (ran = true))
    expect(ran).toBe(true)
  })
  test('页面不回应：照常执行，但下一次调用仍要确认尺寸', async () => {
    const t = tab()
    await emulateViewport(t, 375, 812)
    fake.fireDetach(t)
    metrics.delete(t)
    page.frozen = true
    expect(await drive(withViewport(t, async () => 1), 10000)).toBe(1)
    Object.assign(page, { frozen: false, stuck: true })
    expect((await caught(drive(withViewport(t, async () => 2), 5000))).code).toBe('viewport_lost')
  })
  test('fn 的错误原样透传，模拟保留', async () => {
    const t = tab()
    await emulateViewport(t, 375, 812)
    const boom = new Error('x')
    expect(await caught(withViewport(t, async () => { throw boom }))).toBe(boom)
    expect(await clearViewport(t)).toBe(true)
  })
  test('缩放比例变了：按新比例重发', async () => {
    const t = tab()
    await emulateViewport(t, 375, 812)
    page.zoom = 2
    for (const f of zoomSubs) f({ tabId: t, oldZoomFactor: 1, newZoomFactor: 2 })
    await withViewport(t, async () => {})
    expect(metrics.get(t).width).toBe(750)
  })
})

describe('clearViewport 与自动清理', () => {
  test('关闭：清掉模拟并立即断开，不等 60 秒', async () => {
    const t = tab()
    await emulateViewport(t, 375, 812)
    expect(await clearViewport(t)).toBe(true)
    expect(sent(t, 'Emulation.clearDeviceMetricsOverride')).toHaveLength(1)
    expect(isAttached(t)).toBe(false)
    expect(await clearViewport(t)).toBe(false)
  })
  test('日志模块 hold 着、或有任务在用：只清模拟，不断开', async () => {
    const t = tab()
    await emulateViewport(t, 375, 812)
    holdDebugger(t)
    await clearViewport(t)
    expect(isAttached(t)).toBe(true)
    releaseDebugger(t)
    await emulateViewport(t, 375, 812)
    await withDebugger(t, () => clearViewport(t))
    expect(isAttached(t)).toBe(true)
  })
  test('标签关闭、会话关闭：忘掉模拟', async () => {
    const [a, b] = [tab(), tab()]
    await emulateViewport(a, 375, 812)
    await emulateViewport(b, 375, 812)
    fake.closeTab(a)
    for (const h of fake.sessionsModule.sessionClosedHooks) await h([b], 's')
    expect(isAttached(b)).toBe(false)
    expect(await clearViewport(a)).toBe(false)
    expect(await clearViewport(b)).toBe(false)
  })
})
