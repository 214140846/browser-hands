// sessions 单测：页面弹「离开此页？」拒绝过关闭的标签，会话结束和孤儿清理都不能再关。
// 假浏览器照实测的样子：没人应答时，第一次关只弹框、请求不返回；框开着再关一次，标签直接没了，没保存的内容全丢
import { afterEach, beforeEach, expect, test } from 'bun:test'

type Tab = { id: number; windowId: number; groupId: number; unsaved?: boolean; dialog?: boolean }
const never = () => new Promise<never>(() => {})
const tabs = new Map<number, Tab>()
const groups = new Map<number, any>()
const wins = new Set<number>([1])
const store: any = {}
const local: any = {}
let nextId = 10
let renameStuck = false
let groupsHidden = false // 查不到组：Dia 的空壳窗口，或浏览器没回话
let slowQuery = 0 // 查窗口里有哪些标签要多久
let dragging = false // 用户正在拖标签：浏览器直接退回请求
let onRemoved: (id: number) => Promise<void>
let onDebugger: (source: any, method: string, params: any) => void
const pick = (o: any, k: any) => structuredClone(Object.fromEntries([k].flat().filter((x: string) => x in o).map((x: string) => [x, o[x]])))
const area = (o: any) => ({ get: async (k: any) => pick(o, k), set: async (v: any) => void Object.assign(o, structuredClone(v)) })
const quiet = { addListener() {} }
const open = (windowId = 1) => { const t: Tab = { id: ++nextId, windowId, groupId: -1 }; tabs.set(t.id, t); return t }
const inWindow = (w: number) => [...tabs.values()].filter((t) => t.windowId === w)
async function drop(t: Tab) {
  tabs.delete(t.id)
  if (!inWindow(t.windowId).length) wins.delete(t.windowId)
  await onRemoved(t.id)
}
const chrome: any = {
  debugger: { onEvent: { addListener: (f: any) => (onDebugger = f) } },
  storage: { session: area(store), local: area(local) },
  windows: {
    getLastFocused: async () => ({ id: 1, width: 1200, height: 800 }),
    getAll: async () => [...wins].map((id) => ({ id, width: 1200, height: 800 })),
    create: async () => { const id = ++nextId; wins.add(id); return { id, tabs: [{ ...open(id) }] } },
    // 不等结果就返回；有一个标签弹框，整窗都不关
    remove: async (id: number) => {
      const unsaved = inWindow(id).filter((t) => t.unsaved)
      if (unsaved.length) for (const t of unsaved) t.dialog = true
      else setTimeout(() => inWindow(id).forEach(drop), 500)
    },
  },
  tabs: {
    onCreated: quiet,
    onRemoved: { addListener: (f: any) => (onRemoved = f) },
    get: async (id: number) => { if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`); return { ...tabs.get(id)! } },
    create: async ({ windowId }: any) => ({ ...open(windowId) }),
    query: async (q: any) => (q.windowId !== undefined && slowQuery && (await new Promise((f) => setTimeout(f, slowQuery))), [...tabs.values()]).filter((t) => (q.groupId === undefined || t.groupId === q.groupId) && (q.windowId === undefined || t.windowId === q.windowId)).map((t) => ({ ...t })),
    remove: async (id: number) => {
      const t = tabs.get(id)
      if (!t) throw new Error(`No tab with id: ${id}`)
      if (dragging) throw new Error('Tabs cannot be edited right now (user may be dragging a tab).')
      if (t.unsaved && !t.dialog) { t.dialog = true; return never() }
      await drop(t)
    },
    group: async ({ tabIds, groupId }: any) => {
      const g = groupId ?? ++nextId
      if (!groups.has(g)) groups.set(g, { id: g, title: '', color: 'grey', windowId: tabs.get(tabIds[0])!.windowId })
      for (const id of tabIds) tabs.get(id)!.groupId = g
      return g
    },
  },
  tabGroups: {
    onUpdated: quiet,
    query: async (q: any) => [...groups.values()].filter((g) => !groupsHidden && (q.windowId === undefined || g.windowId === q.windowId) && [...tabs.values()].some((t) => t.groupId === g.id)).map((g) => ({ ...g })),
    update: async (id: number, p: any) => (renameStuck ? never() : Object.assign(groups.get(id), p)),
  },
}
;(globalThis as any).chrome = chrome
// 浏览器不回话要等 10 秒：时间缩到 1/50，免得每条都等满
const realTimeout = globalThis.setTimeout
globalThis.setTimeout = ((f: any, ms = 0, ...a: any[]) => realTimeout(f, ms / 50, ...a)) as any
const { setBrowser } = (await import('../../extension/browser.js')) as any
const mod: any = await import('../../extension/sessions.js')
const { beginCall, endCall, closeSession, joinGroup, setTask, sweepOrphans } = mod
const listeners = [onRemoved!, onDebugger!] as const // reload() 会换成新模块的，每条开始前换回来

/** 照 dispatch 的做法调：收到调用就拍下 agent 知道哪些没关掉，结果送到了才算它知道。lost = 结果没送到（超时、被停止） */
async function call(run: (known: Set<number>) => Promise<any>, lost = false) {
  const r = await run(mod.knownOpen())
  if (r.openTabIds && !lost) mod.tellOpen(r.openTabIds)
  return r
}
const closeGroup = (id: string, lost = false) => call((known) => mod.closeGroup(id, known), lost)
const closeOwnTab = async (s: any, id: number, lost = false) => !(await call(async (known) => ((await mod.closeOwnTab(s, id, known)) ? {} : { openTabIds: [id] }), lost)).openTabIds
const alive = (id: number) => tabs.has(id)
const titleOf = (id: number) => groups.get(tabs.get(id)!.groupId)?.title
const ownedKeys = () => Object.keys(local.ownedGroups ?? {})
let n = 0
const fresh = (name: string) => `claude-code-${String(++n).padStart(8, '0')}@${name}`
/** 一个会话，两个标签，后一个有没保存的内容 */
async function session(name: string, opts = {}) {
  const s = await beginCall(fresh(name), opts)
  const extra = open(s.windowId)
  await joinGroup(s, extra.id)
  tabs.get(extra.id)!.unsaved = true
  endCall(s)
  return { s, main: s.mainTabId as number, unsaved: extra.id }
}

/** 扩展重新加载：会话没了，模块从头来过，启动时自己会清一遍 */
async function reload() {
  for (const k of Object.keys(store)) delete store[k]
  await import(`../../extension/sessions.js?reload=${++n}`)
  await new Promise((f) => realTimeout(f, 900))
}
/** 浏览器重启：标签和组恢复出来，编号全换；弹着的框没了，页面也没收到过点击，一关就关掉 */
async function restart() {
  const map = new Map<number, number>()
  for (const t of [...tabs.values()]) {
    tabs.delete(t.id)
    if (t.groupId >= 0 && !map.has(t.groupId)) {
      map.set(t.groupId, ++nextId)
      groups.set(nextId, { ...groups.get(t.groupId), id: nextId })
    }
    tabs.set(++nextId, { ...t, id: nextId, groupId: map.get(t.groupId) ?? -1, dialog: false, unsaved: false, was: t.id } as Tab)
  }
  await reload()
}
const restored = (old: number) => [...tabs.values()].some((t: any) => t.was === old)

beforeEach(async () => {
  await setBrowser('chrome')
  renameStuck = dragging = groupsHidden = false
  slowQuery = 0
  ;[onRemoved, onDebugger] = listeners
  local.askedToClose = {}
  local.askedSince = 0 // 一直是会记名单的版本
  tabs.clear()
  groups.clear()
  wins.clear()
  wins.add(1)
  open() // 用户自己的标签
})
afterEach(async () => { for (const id of Object.keys(store.sessions ?? {})) await closeSession(id) })

test('会话结束时才第一次被拒绝：只问一次，之后的清理也不再关', async () => {
  const { s, main, unsaved } = await session('end')
  await closeSession(s.id)
  expect([alive(main), alive(unsaved)]).toEqual([false, true])
  expect(titleOf(unsaved)).toBe('❗ end')
  await reload()
  await reload()
  expect(alive(unsaved)).toBe(true)
  await restart()
  expect(restored(unsaved)).toBe(true)
})
test('tabs_close_group 被拒绝过：会话结束和清理都不再关', async () => {
  const { s, main, unsaved } = await session('group')
  expect(await closeGroup(s.id)).toEqual({ closedTabIds: [main], openTabIds: [unsaved] })
  expect(titleOf(unsaved)).toBe('❗ group')
  expect(ownedKeys()).not.toContain(`group|${s.color}`)
  await closeSession(s.id)
  await sweepOrphans()
  expect(alive(unsaved)).toBe(true)
})
test('tabs_close_mcp 被拒绝过：会话结束时不再关，别的标签照关', async () => {
  const { s, main, unsaved } = await session('one')
  expect(await closeOwnTab(s, unsaved)).toBe(false)
  await closeSession(s.id)
  await reload()
  expect([alive(main), alive(unsaved)]).toEqual([false, true])
})
test('中途关某个标签被拒，收尾照常关整组：不再关它；指名再关它才关', async () => {
  const { s, main, unsaved } = await session('mid')
  expect(await closeOwnTab(s, unsaved)).toBe(false)
  expect(await closeGroup(s.id)).toEqual({ closedTabIds: [main], openTabIds: [unsaved] })
  expect(await closeGroup(s.id)).toEqual({ closedTabIds: [], openTabIds: [unsaved] })
  expect(alive(unsaved)).toBe(true)
  expect(await closeOwnTab(s, unsaved)).toBe(true)
})
test('单独关被拒，关整组，会话结束，重新加载：标签一直留着', async () => {
  const { s, unsaved } = await session('whole')
  await closeOwnTab(s, unsaved)
  await closeGroup(s.id)
  await closeSession(s.id)
  await reload()
  expect(alive(unsaved)).toBe(true)
})
test('从不记名单的旧版升级、重新加载：旧版留下的组不知道问没问过，不关；升级后新建的遗留组照关', async () => {
  const { s, unsaved } = await session('up')
  clearTimeout(s.timer)
  tabs.get(unsaved)!.dialog = true // 旧版问过一次，没留下记录
  delete local.askedToClose
  delete local.askedSince
  await new Promise((f) => realTimeout(f, 5))
  await reload()
  expect([alive(unsaved), titleOf(unsaved)]).toEqual([true, '❗ up'])
  expect(ownedKeys()).not.toContain(`up|${s.color}`)
  await reload()
  expect(alive(unsaved)).toBe(true)
  const later = await session('later')
  clearTimeout(later.s.timer)
  await reload()
  expect([alive(later.main), alive(later.unsaved)]).toEqual([false, true]) // 第一次问，页面拒绝
})
test('从旧版升级时没查到旧组，之后同名同色的新会话又登记了同一个键：也不关', async () => {
  const { s, unsaved } = await session('hidden')
  clearTimeout(s.timer)
  tabs.get(unsaved)!.dialog = true
  delete local.askedToClose
  delete local.askedSince
  groupsHidden = true
  await reload()
  groupsHidden = false
  local.ownedGroups = { [`hidden|${s.color}`]: Date.now() + 1000 }
  await reload()
  expect([alive(unsaved), titleOf(unsaved)]).toEqual([true, '❗ hidden'])
})
test('关闭请求还没返回，会话就结束了：不发第二次', async () => {
  const { s, main, unsaved } = await session('inflight')
  const p = closeOwnTab(s, unsaved)
  await new Promise((f) => realTimeout(f, 20))
  await Promise.all([p, closeSession(s.id)])
  expect([alive(main), alive(unsaved)]).toEqual([false, true])
})
test('关闭请求还没返回，扩展就重新加载：启动清理不发第二次', async () => {
  const { s, unsaved } = await session('midway')
  const p = closeSession(s.id)
  await new Promise((f) => realTimeout(f, 20))
  await reload()
  await p
  await reload()
  expect(alive(unsaved)).toBe(true)
})
test('同时调 tabs_close_mcp 和 tabs_close_group：同一个标签只问一次', async () => {
  const { s, main, unsaved } = await session('both')
  const [one, group] = await Promise.all([closeOwnTab(s, unsaved), closeGroup(s.id)])
  expect(one).toBe(false)
  expect(group).toEqual({ closedTabIds: [main], openTabIds: [unsaved] })
  expect(alive(unsaved)).toBe(true)
})
test('同时调，关单个标签的那次排在关整组之后才执行：也不发第二次', async () => {
  const { s, unsaved } = await session('after')
  const known = mod.knownOpen() // 两次调用同时收到
  await closeGroup(s.id)
  expect(await mod.closeOwnTab(s, unsaved, known)).toBe(false)
  expect(alive(unsaved)).toBe(true)
})
test('会话结束时在查窗口，上一次请求恰好这时等满：不发第二次', async () => {
  const { s, unsaved } = await session('gap')
  const p = closeOwnTab(s, unsaved)
  await new Promise((f) => realTimeout(f, 100))
  slowQuery = 9000
  await Promise.all([p, closeSession(s.id)])
  expect(alive(unsaved)).toBe(true)
})
test('整次调用超时、agent 不知道结果就重试：不发第二次，告诉它没关掉；知道了再调才关', async () => {
  const { s, unsaved } = await session('late')
  await closeGroup(s.id, true)
  expect(await closeOwnTab(s, unsaved)).toBe(false)
  expect(alive(unsaved)).toBe(true)
  expect(await closeOwnTab(s, unsaved)).toBe(true)
  const two = await session('late2')
  await closeOwnTab(two.s, two.unsaved, true)
  expect(await closeOwnTab(two.s, two.unsaved)).toBe(false)
  expect(alive(two.unsaved)).toBe(true)
  expect(await closeOwnTab(two.s, two.unsaved)).toBe(true)
})
test('第一次还没返回就又调一次 tabs_close_group：排队的那次不发第二次', async () => {
  const { s, main, unsaved } = await session('queue')
  const [a, b] = await Promise.all([closeGroup(s.id), closeGroup(s.id)])
  expect([a, b]).toEqual([{ closedTabIds: [main], openTabIds: [unsaved] }, { closedTabIds: [], openTabIds: [unsaved] }])
  expect(alive(unsaved)).toBe(true)
})
test('主页面换掉了：不再算拒绝过，会话结束照常关；iframe 换页不算', async () => {
  const a = await session('left')
  const b = await session('frame')
  for (const x of [a, b]) await closeOwnTab(x.s, x.unsaved)
  Object.assign(tabs.get(a.unsaved)!, { unsaved: false, dialog: false })
  onDebugger({ tabId: a.unsaved }, 'Page.frameNavigated', { frame: { id: 'm' } })
  onDebugger({ tabId: b.unsaved }, 'Page.frameNavigated', { frame: { id: 'c', parentId: 'm' } })
  await new Promise((f) => realTimeout(f, 10))
  await Promise.all([closeSession(a.s.id), closeSession(b.s.id)])
  expect([alive(a.unsaved), alive(b.unsaved)]).toEqual([false, true])
})
test('用户正在拖标签、浏览器直接退回请求：不算拒绝，登记留着，下次启动时清掉', async () => {
  const { s, main, unsaved } = await session('drag')
  tabs.get(unsaved)!.unsaved = false
  dragging = true
  await expect(closeOwnTab(s, main)).rejects.toThrow('dragging')
  await closeSession(s.id)
  expect([alive(main), alive(unsaved)]).toEqual([true, true])
  expect(ownedKeys()).toContain(`drag|${s.color}`)
  dragging = false
  await reload()
  expect([alive(main), alive(unsaved)]).toEqual([false, false])
})
test('清单模式：被拒绝过的，会话结束时不再关', async () => {
  await setBrowser('arc')
  const { s, unsaved } = await session('list')
  await closeGroup(s.id)
  await closeSession(s.id)
  expect(alive(unsaved)).toBe(true)
})
test('扩展重新加载后会话没了：清理时第一次被拒绝，以后不再关；同名的别的遗留组照关', async () => {
  const { s, unsaved } = await session('orphan')
  clearTimeout(s.timer) // 真重载时旧模块就没了，它的定时器不会再改组名
  const other = open()
  groups.set(900, { id: 900, title: '✅ orphan', color: s.color, windowId: 1 })
  tabs.get(other.id)!.groupId = 900
  await reload()
  expect([alive(unsaved), alive(other.id), titleOf(unsaved)]).toEqual([true, false, '❗ orphan'])
  await reload()
  expect(alive(unsaved)).toBe(true)
  await restart()
  expect(restored(unsaved)).toBe(true)
})
test('留下的组之后，同名同色的新会话又登记了同样的键：浏览器重启后也不会误关留下的', async () => {
  const { s, unsaved } = await session('same')
  await closeSession(s.id)
  local.ownedGroups = { ...local.ownedGroups, [`same|${s.color}`]: Date.now() }
  await restart()
  expect(restored(unsaved)).toBe(true)
})
test('改组名一直不返回、界面上还是旧名字：浏览器重启后的清理也不关它', async () => {
  const { s, unsaved } = await session('stuck')
  expect(titleOf(unsaved)).toMatch(/^(⌛|✅) stuck$/)
  renameStuck = true
  await setTask(s, 'job') // 旧名字、新名字各登记了一条，界面上还是旧的
  await closeSession(s.id)
  expect(titleOf(unsaved)).toMatch(/^(⌛|✅) stuck$/)
  await restart()
  expect(restored(unsaved)).toBe(true)
})
test('自己开的窗口：整窗关闭也只问一次，不紧接着再关标签', async () => {
  const s = await beginCall(fresh('win'), { newWindow: true })
  tabs.get(s.mainTabId)!.unsaved = true
  endCall(s)
  await closeSession(s.id)
  expect(alive(s.mainTabId)).toBe(true)
})
test('自己开的窗口里还有别的标签：别的照关，没保存的留下', async () => {
  const { s, main, unsaved } = await session('win2', { newWindow: true })
  expect(await closeGroup(s.id)).toEqual({ closedTabIds: [main], openTabIds: [unsaved] })
  await closeSession(s.id)
  expect(alive(unsaved)).toBe(true)
})
test('自己开的窗口、都能关：窗口照样整个关掉', async () => {
  const { s, main, unsaved } = await session('win3', { newWindow: true })
  tabs.get(unsaved)!.unsaved = false
  const w = s.windowId
  expect((await closeGroup(s.id)).closedTabIds.sort()).toEqual([main, unsaved].sort())
  expect(wins.has(w)).toBe(false)
})
test('关整组没关掉，agent 指名再关它：照关；会话接着用时恢复正常标题和登记', async () => {
  const { s, unsaved } = await session('again')
  await closeGroup(s.id)
  expect(await closeOwnTab(s, unsaved)).toBe(true)
  await beginCall(s.id)
  endCall(s)
  await setTask(s, 'job')
  expect(titleOf(s.mainTabId)).toMatch(/^(⌛|✅) again · job$/)
  expect(ownedKeys()).toContain(`again · job|${s.color}`)
  await closeSession(s.id)
  expect(alive(s.mainTabId)).toBe(false)
})
