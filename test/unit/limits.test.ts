// limits 单测：单次接口的时限、整次调用的上限、超时说明
import { describe, expect, test } from 'bun:test'
;(globalThis as any).chrome = {
  tabs: { get: async (id: number) => ({ id }), query: () => new Promise(() => {}), remove: () => { throw new Error('sync boom') }, create: async () => { throw new Error('No window with id: 9.') } },
}
const mod = (await import('../../extension/limits.js')) as any
const { api, API_LIMIT_MS, callLimitMs, createTab, getTab, limited, makeTrail, SERVER_GRACE_MS } = mod
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('expected rejection') }, (e) => e)

test('导出面', () => {
  expect(Object.keys(mod).sort()).toEqual(['API_LIMIT_MS', 'SERVER_GRACE_MS', 'api', 'callLimitMs', 'createTab', 'createWindow', 'getTab', 'limited', 'makeTrail'])
  expect([API_LIMIT_MS, SERVER_GRACE_MS]).toEqual([10000, 5000])
})

describe('limited', () => {
  test('到时没回：browser_timeout，message 说得出是哪个接口、等了多久', async () => {
    const e = await caught(limited('chrome.tabs.group', () => new Promise(() => {}), 20))
    expect(e.code).toBe('browser_timeout')
    expect(e.message).toBe('chrome.tabs.group got no answer from the browser within 20 ms')
  })
  test('按时回来：原样给结果；失败原样透传；同步抛错也变成拒绝', async () => {
    expect(await limited('x', async () => 7, 50)).toBe(7)
    const err = new Error('native')
    expect(await caught(limited('x', async () => { throw err }, 50))).toBe(err)
    expect(await caught(limited('x', () => { throw err }, 50))).toBe(err)
  })
  test('api.* 转给同名 chrome 接口，参数、结果、错误不变', async () => {
    expect(await api.tabs.get(3)).toEqual({ id: 3 })
    expect((await caught(api.tabs.create({}))).message).toBe('No window with id: 9.')
    expect((await caught(api.tabs.remove(1))).message).toBe('sync boom')
  })
  test('api.* 不回话：API_LIMIT_MS 后报错', async () => {
    const t = Date.now()
    expect((await caught(api.tabs.query({}))).message).toContain('chrome.tabs.query')
    expect(Date.now() - t).toBeLessThan(API_LIMIT_MS + 500)
  }, 12000)
})

describe('getTab / createTab', () => {
  const swap = async (over: any, fn: () => Promise<void>) => { const t = (globalThis as any).chrome.tabs; const old = { ...t }; Object.assign(t, over); try { await fn() } finally { Object.assign(t, old) } }
  test('标签不存在返回 null；浏览器没回话要抛错，不能当成不存在', async () => {
    await swap({ get: async () => { throw new Error('No tab with id: 3.') } }, async () => expect(await getTab(3)).toBeNull())
    await swap({ get: () => new Promise(() => {}) }, async () => expect((await caught(getTab(3))).code).toBe('browser_timeout'))
  }, 12000)
  test('放弃等待之后才开出来的标签：立刻关掉，不留在用户的标签栏里', async () => {
    const removed: number[] = []
    let open!: (t: any) => void
    await swap({ create: () => new Promise((r) => (open = r)), remove: async (id: number) => void removed.push(id) }, async () => {
      expect((await caught(createTab({}))).code).toBe('browser_timeout')
      open({ id: 77 })
      await Bun.sleep(5)
      expect(removed).toEqual([77])
    })
  }, 12000)
})

describe('callLimitMs', () => {
  test('server 等得比插件久；常规调用加上余量仍在 60 秒内（多数 MCP 客户端的默认上限）', () => {
    for (const m of ['computer', 'read_page', 'navigate', 'javascript_tool', 'webmcp_call', 'form_input', 'tabs_context_mcp', 'find_ai']) expect(callLimitMs(m, {}) + SERVER_GRACE_MS).toBeLessThan(60000)
  })
  test('本来就要等的动作，加上它自己的时长', () => {
    const base = callLimitMs('computer', { action: 'left_click' })
    expect(callLimitMs('computer', { action: 'wait', duration: 10 })).toBe(base + 10000)
    expect(callLimitMs('computer', { action: 'type', text: 'x'.repeat(1000) })).toBeGreaterThan(base)
    expect(callLimitMs('computer', { action: 'key', text: 'Tab Enter', repeat: 100 })).toBeGreaterThan(base)
    expect(callLimitMs('gif_creator', { action: 'export' })).toBeGreaterThan(150000)
  })
  test('时长不是正数时不影响上限；再长的文字也有上限', () => {
    const base = callLimitMs('computer', {})
    for (const duration of [NaN, -5, '9', undefined, null]) expect(callLimitMs('computer', { action: 'wait', duration })).toBe(base)
    expect(callLimitMs('computer', { action: 'wait', duration: Infinity })).toBeLessThan(120000)
    expect(Number.isFinite(callLimitMs('computer', { action: 'type', text: 'x'.repeat(1e6) }))).toBe(true)
  })
  test('等人点按钮、等任务结束的两个不限', () => {
    expect(callLimitMs('jev_task_guard')).toBe(Infinity)
    expect(callLimitMs('connect_request')).toBe(Infinity)
  })
})

describe('makeTrail', () => {
  test('说明做完了哪几步、卡在哪一步、输入发没发出去', () => {
    const t = makeTrail()
    expect(t.text()).toBe('')
    t.at('find the target')
    t.input = 'none'
    expect(t.text()).toBe('Stuck at: find the target. No input was sent, and none will be sent later.')
    t.at('press the mouse button')
    t.input = 'sending'
    expect(t.text()).toBe('Finished: find the target. Stuck at: press the mouse button. Part of the input was already sent. Read the page before you repeat it.')
  })
})
