// sessions 单测：浏览器不回某个分组 / 窗口接口时，只影响那一次，不拖住别的会话，也不让调用永不返回
import { afterEach, beforeEach, expect, test } from 'bun:test'

type Tab = { id: number; windowId: number; groupId: number }
const never = () => new Promise<never>(() => {})
const tabs = new Map<number, Tab>()
const groups = new Map<number, any>()
const store: any = {}
const local: any = {}
let nextId = 10
let wins: any[] = []
let created: (t: any) => Promise<void>
const stalled = { group: (_id: number) => false, query: (_w?: number) => false, update: false, tabs: false, win: false }
const held = new Set<number>() // 页面弹着「离开此页？」的标签：关它不返回，标签也还在
const pick = (o: any, k: any) => Object.fromEntries([k].flat().filter((x: string) => x in o).map((x: string) => [x, o[x]]))
const area = (o: any) => ({ get: async (k: any) => pick(o, k), set: async (v: any) => void Object.assign(o, structuredClone(v)) })
const quiet = { addListener() {} }
const chrome: any = {
  storage: { session: area(store), local: area(local) },
  windows: { getLastFocused: async () => wins[0], getAll: async () => wins },
  tabs: {
    onCreated: { addListener: (f: any) => (created = f) },
    onRemoved: quiet,
    get: async (id: number) => { if (stalled.tabs) return never(); if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`); return { ...tabs.get(id)! } },
    create: async ({ windowId, active }: any) => { const t = { id: ++nextId, windowId, groupId: -1, active }; tabs.set(t.id, t); return { ...t } },
    query: async (q: any) => stalled.tabs || (stalled.win && q.windowId !== undefined) ? never() : [...tabs.values()].filter((t) => (q.groupId === undefined || t.groupId === q.groupId) && (q.windowId === undefined || t.windowId === q.windowId)),
    remove: async (id: number) => (held.has(id) ? never() : void tabs.delete(id)),
    group: async ({ tabIds, groupId }: any) => {
      if (stalled.group(tabIds[0])) return never()
      const g = groupId ?? ++nextId
      if (!groups.has(g)) groups.set(g, { id: g, title: '', color: 'grey', windowId: tabs.get(tabIds[0])!.windowId })
      for (const id of tabIds) tabs.get(id)!.groupId = g
      return g
    },
  },
  tabGroups: {
    onUpdated: quiet,
    // 和 Dia 一样：查询范围里只要有空壳窗口就永不返回
    query: async (q: any) => (stalled.query(q.windowId) ? never() : [...groups.values()].filter((g) => q.windowId === undefined || g.windowId === q.windowId)),
    get: async (id: number) => (stalled.query(undefined) ? never() : groups.get(id)),
    update: async (id: number, p: any) => (stalled.update ? never() : Object.assign(groups.get(id), p)),
  },
}
;(globalThis as any).chrome = chrome
const { setBrowser } = (await import('../../extension/browser.js')) as any
await setBrowser('chrome')
const { admit, beginCall, closeGroup, endCall, closeSession, joinGroup, listTabs, setTask, sweepOrphans } = (await import('../../extension/sessions.js')) as any
const timed = async (p: Promise<any>) => { const t = Date.now(); const v = await p; return { v, ms: Date.now() - t } }

beforeEach(() => {
  wins = [{ id: 1, width: 1200, height: 800 }]
  stalled.group = () => false
  stalled.query = () => false
  stalled.update = false
  stalled.tabs = false
  stalled.win = false
})
afterEach(async () => {
  held.clear() // 先放开，收尾才关得掉
  for (const id of ['A', 'B']) await closeSession(id)
})

test('一个会话的分组调用卡住时，别的会话照常开工', async () => {
  const first = nextId + 1
  stalled.group = (id) => id === first
  const a = beginCall('A')
  await Bun.sleep(5)
  const b = await timed(beginCall('B'))
  expect(b.ms).toBeLessThan(500)
  expect(b.v.groupId).toBeGreaterThan(0)
  await a
}, 14000)
test('浏览器不回分组调用：标签照常可用，会话改记标签清单', async () => {
  stalled.group = () => true
  const { v: s, ms } = await timed(beginCall('A'))
  expect(ms).toBeLessThan(11500)
  expect((await listTabs(s)).map((t: Tab) => t.id)).toEqual([s.mainTabId])
  endCall(s)
  expect((await timed(beginCall('A'))).ms).toBeLessThan(200) // 之后不再去碰分组接口
}, 14000)
test('改组名不返回：最多耽误 1 秒，而且不会每次调用都再等一遍', async () => {
  stalled.update = true
  expect((await timed(beginCall('A'))).ms).toBeLessThan(1500)
  expect((await timed(beginCall('A'))).ms).toBeLessThan(200)
}, 5000)
test('有 0×0 的空壳窗口：不在里面开标签，查组也不碰它', async () => {
  wins = [{ id: 7, width: 0, height: 0 }, { id: 1, width: 1200, height: 800 }]
  stalled.query = (w) => w === undefined || w === 7
  const { v: s, ms } = await timed(beginCall('A'))
  expect(s.windowId).toBe(1)
  await setTask(s, 'job')
  expect(groups.get(s.groupId).title).toContain('job')
  expect((await timed(sweepOrphans())).ms + ms).toBeLessThan(500)
}, 5000)
test.each(['标签组', '标签清单'])('%s模式：查标签一时没回话，只有这次调用失败，会话的标签不会丢', async (mode) => {
  stalled.group = () => mode === '标签清单'
  const s = await beginCall('A')
  const main = s.mainTabId
  stalled.tabs = true
  const errs = await Promise.all([beginCall('A'), admit(s, main), closeGroup('A')].map((p) => p.then(() => 'ok', (e: any) => e.code)))
  expect(errs).toEqual(['browser_timeout', 'browser_timeout', 'browser_timeout']) // 不能说成「不是本会话的标签」或「已关 0 个」
  stalled.tabs = false
  expect((await beginCall('A')).mainTabId).toBe(main)
  await admit(s, main)
}, 45000)
test('关标签前查不到窗口里还有没有别的标签：补开的空标签留在后台，不切走用户正看的', async () => {
  const s = await beginCall('A')
  const main = s.mainTabId
  stalled.win = true
  await closeGroup('A')
  expect(tabs.has(main)).toBe(false)
  expect(tabs.get(nextId)).toMatchObject({ windowId: 1, active: false })
}, 14000)
test('会话结束时列不出标签（清单模式）：按记着的编号关掉，不留在用户的标签栏里', async () => {
  stalled.group = () => true
  const s = await beginCall('A')
  const main = s.mainTabId
  stalled.tabs = true
  await closeSession('A')
  expect(tabs.has(main)).toBe(false)
}, 70000)
test('网页弹出新标签时查「谁打开的」没回话：再问一次，不当成不是本会话的', async () => {
  const s = await beginCall('A')
  const child = await chrome.tabs.create({ windowId: 1 })
  stalled.tabs = true
  const p = created({ id: child.id, openerTabId: s.mainTabId })
  await Bun.sleep(50)
  stalled.tabs = false
  await p
  await admit(s, child.id)
}, 30000)

// 下面几条：浏览器慢的时候，会话开出来的标签也不能没人关
test('标签还没开出来，会话就结束了：开出来之后照样关掉', async () => {
  const before = new Set(tabs.keys())
  const create = chrome.tabs.create
  chrome.tabs.create = async (a: any) => (await Bun.sleep(200), create(a))
  try {
    const call = beginCall('A').catch(() => {})
    await Bun.sleep(20)
    await closeSession('A')
    await call
  } finally { chrome.tabs.create = create }
  await Bun.sleep(20)
  expect([...tabs.keys()].filter((id) => !before.has(id))).toEqual([])
}, 14000)
test('标签开出来了，没进组就失败：会话结束时照样关掉', async () => {
  const before = new Set(tabs.keys())
  stalled.group = () => (stalled.tabs = true) // 分组不回话，接着查标签也不回话
  expect(await beginCall('A').then(() => 'ok', (e: any) => e.code)).toBe('browser_timeout')
  stalled.tabs = false
  expect([...tabs.keys()].filter((id) => !before.has(id)).length).toBe(1)
  await closeSession('A')
  expect([...tabs.keys()].filter((id) => !before.has(id))).toEqual([])
}, 30000)
test('会话结束之后才来入组的标签：关掉，不另建一个没人管的组', async () => {
  const s = await beginCall('A')
  await closeSession('A')
  const late = await chrome.tabs.create({ windowId: 1 })
  const n = groups.size
  await joinGroup(s, late.id).catch(() => {})
  expect(tabs.has(late.id)).toBe(false)
  expect(groups.size).toBe(n)
}, 14000)
test('开新窗口迟到：放弃等待之后才开出来的，立刻关掉', async () => {
  let open = (_w: any) => {}
  const closed: number[] = []
  chrome.windows.create = () => new Promise((r) => (open = r))
  chrome.windows.remove = async (id: number) => void closed.push(id)
  const code = await beginCall('A', { newWindow: true }).then(() => 'ok', (e: any) => e.code)
  expect(code).toBe('browser_timeout')
  open({ id: 77, tabs: [{ id: 770, windowId: 77 }] })
  await Bun.sleep(20)
  expect(closed).toEqual([77])
}, 14000)

// 页面弹「离开此页？」时，关标签的请求不返回，标签也还在
const ownedKeys = () => Object.keys(local.ownedGroups ?? {})
const twoTabs = async (id: string) => {
  const s = await beginCall(id)
  const extra = await chrome.tabs.create({ windowId: 1 })
  await joinGroup(s, extra.id)
  endCall(s)
  return { s, main: s.mainTabId as number, extra: extra.id as number }
}
test.each([['标签组', false], ['清单', true]])('%s：关整组时有标签没关掉，只报真关掉的；没关掉的还归本会话，再关一次就清掉', async (_n, list) => {
  stalled.group = () => list
  const { s, main, extra } = await twoTabs('A')
  held.add(extra)
  expect(await closeGroup('A')).toEqual({ closedTabIds: [main], openTabIds: [extra] })
  expect(tabs.has(extra)).toBe(true)
  await admit(s, extra) // 还能操作它
  expect((await beginCall('A', { lazy: true })).mainTabId).toBe(extra) // 主标签改成还在的那个，不另开空白页
  endCall(s)
  held.clear()
  expect(await closeGroup('A')).toEqual({ closedTabIds: [extra] })
  expect(tabs.has(extra)).toBe(false)
  expect(await listTabs(s)).toEqual([])
}, 60000)
test('标签组：没关掉时登记还在；会话结束也没关掉，留给孤儿清理去关', async () => {
  const { s, extra } = await twoTabs('claude-code-0000000f@left')
  const key = `left|${s.color}`
  held.add(extra)
  await closeGroup(s.id)
  expect(ownedKeys()).toContain(key)
  await closeSession(s.id)
  expect(ownedKeys()).toContain(key)
  expect(tabs.has(extra)).toBe(true)
  held.clear()
  expect(await sweepOrphans()).toBe(1)
  expect(tabs.has(extra)).toBe(false)
}, 60000)
test('关完去查标签，浏览器没回话：不当成已关', async () => {
  const { main, extra } = await twoTabs('A')
  const { get } = chrome.tabs
  chrome.tabs.get = (id: number) => (id === extra ? never() : get(id))
  try {
    expect(await closeGroup('A')).toEqual({ closedTabIds: [main], openTabIds: [extra] })
  } finally { chrome.tabs.get = get }
}, 30000)
test('没关掉的标签还在时要 new_window：报错写明另一条路，不让 agent 绕回 tabs_close_group', async () => {
  const { extra } = await twoTabs('A')
  held.add(extra)
  await closeGroup('A')
  const e = await beginCall('A', { newWindow: true }).then(() => undefined, (x: any) => x)
  expect(e.code).toBe('invalid_params')
  expect(e.message).toContain('tabs_create_mcp')
}, 30000)
test('关标签报错但标签早就没了：算关掉', async () => {
  const { main, extra } = await twoTabs('A')
  const remove = chrome.tabs.remove
  chrome.tabs.remove = async (id: number) => { tabs.delete(id); throw new Error(`No tab with id: ${id}`) }
  try {
    expect(await closeGroup('A')).toEqual({ closedTabIds: [main, extra] })
  } finally { chrome.tabs.remove = remove }
}, 14000)
