// sessions 单测：浏览器不回某个分组 / 窗口接口时，只影响那一次，不拖住别的会话，也不让调用永不返回
import { afterEach, beforeEach, expect, test } from 'bun:test'

type Tab = { id: number; windowId: number; groupId: number }
const never = () => new Promise<never>(() => {})
const tabs = new Map<number, Tab>()
const groups = new Map<number, any>()
const store: any = {}
let nextId = 10
let wins: any[] = []
const stalled = { group: (_id: number) => false, query: (_w?: number) => false, update: false }
const pick = (o: any, k: any) => Object.fromEntries([k].flat().filter((x: string) => x in o).map((x: string) => [x, o[x]]))
const area = (o: any) => ({ get: async (k: any) => pick(o, k), set: async (v: any) => void Object.assign(o, structuredClone(v)) })
const quiet = { addListener() {} }
const chrome: any = {
  storage: { session: area(store), local: area({}) },
  windows: { getLastFocused: async () => wins[0], getAll: async () => wins },
  tabs: {
    onCreated: quiet,
    onRemoved: quiet,
    get: async (id: number) => { if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`); return { ...tabs.get(id)! } },
    create: async ({ windowId }: any) => { const t = { id: ++nextId, windowId, groupId: -1 }; tabs.set(t.id, t); return { ...t } },
    query: async (q: any) => [...tabs.values()].filter((t) => (q.groupId === undefined || t.groupId === q.groupId) && (q.windowId === undefined || t.windowId === q.windowId)),
    remove: async (id: number) => void tabs.delete(id),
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
const { beginCall, endCall, closeSession, listTabs, setTask, sweepOrphans } = (await import('../../extension/sessions.js')) as any
const timed = async (p: Promise<any>) => { const t = Date.now(); const v = await p; return { v, ms: Date.now() - t } }

beforeEach(() => {
  wins = [{ id: 1, width: 1200, height: 800 }]
  stalled.group = () => false
  stalled.query = () => false
  stalled.update = false
})
afterEach(async () => { for (const id of ['A', 'B']) await closeSession(id) })

test('一个会话的分组调用卡住时，别的会话照常开工', async () => {
  const first = nextId + 1
  stalled.group = (id) => id === first
  const a = beginCall('A')
  await Bun.sleep(5)
  const b = await timed(beginCall('B'))
  expect(b.ms).toBeLessThan(500)
  expect(b.v.groupId).toBeGreaterThan(0)
  await a
}, 9000)
test('浏览器不回分组调用：标签照常可用，会话改记标签清单', async () => {
  stalled.group = () => true
  const { v: s, ms } = await timed(beginCall('A'))
  expect(ms).toBeLessThan(6500)
  expect((await listTabs(s)).map((t: Tab) => t.id)).toEqual([s.mainTabId])
  endCall(s)
  expect((await timed(beginCall('A'))).ms).toBeLessThan(200) // 之后不再去碰分组接口
}, 9000)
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
