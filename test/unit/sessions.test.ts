import { beforeEach, describe, expect, test } from 'bun:test'

// sessions 单测专用的假 chrome：标签 / 窗口 / 标签组 / storage.session，只模拟 sessions.js 用到的部分
type Fn = (...a: any[]) => any
const hub = () => {
  const ls = new Set<Fn>()
  return { addListener: (f: Fn) => void ls.add(f), fire: (...a: any[]) => Promise.all([...ls].map((f) => f(...a))) }
}
const tabs = new Map<number, { id: number; windowId: number; groupId: number; title?: string }>()
let nextTab = 100
let nextGroup = 1
const grouped: any[] = []
const updates: any[] = []
const store: Record<string, any> = {}
const local: Record<string, any> = {}
const groups = new Map<number, { id: number; title: string; color: string; windowId: number }>()
const removed: number[] = []
const created: any[] = []
const onCreated = hub()
const onRemoved = hub()
const chrome: any = {
  storage: {
    session: {
      get: async (keys: string | string[]) => Object.fromEntries([keys].flat().filter((k) => k in store).map((k) => [k, store[k]])),
      set: async (o: object) => void Object.assign(store, o),
    },
    local: {
      get: async (keys: string | string[]) => Object.fromEntries([keys].flat().filter((k) => k in local).map((k) => [k, structuredClone(local[k])])),
      set: async (o: object) => void Object.assign(local, structuredClone(o)),
    },
  },
  windows: { getLastFocused: async () => ({ id: 1 }), getAll: async () => [{ id: 1 }] },
  tabs: {
    get: async (id: number) => {
      const t = tabs.get(id)
      if (!t) throw new Error(`No tab with id: ${id}`)
      return { ...t }
    },
    create: async (arg: { windowId: number }) => {
      created.push(arg)
      const t = { id: nextTab++, windowId: arg.windowId, groupId: -1 }
      tabs.set(t.id, t)
      return { ...t }
    },
    query: async (q: { groupId?: number; windowId?: number }) =>
      [...tabs.values()].filter((t) => (q.groupId === undefined || t.groupId === q.groupId) && (q.windowId === undefined || t.windowId === q.windowId)).map((t) => ({ ...t })),
    remove: async (id: number) => {
      if (!tabs.delete(id)) throw new Error(`No tab with id: ${id}`)
      removed.push(id)
      await onRemoved.fire(id)
    },
    group: async (arg: any) => {
      grouped.push(arg)
      const g = arg.groupId ?? nextGroup++
      if (!groups.has(g)) groups.set(g, { id: g, title: '', color: 'grey', windowId: tabs.get(arg.tabIds[0])!.windowId })
      for (const id of arg.tabIds) tabs.get(id)!.groupId = g
      return g
    },
    onCreated,
    onRemoved,
  },
  tabGroups: {
    get: async (id: number) => {
      const g = groups.get(id)
      if (!g || ![...tabs.values()].some((t) => t.groupId === id)) throw new Error(`No group with id: ${id}`)
      return { ...g }
    },
    // Chrome 里没有标签的组自动消失
    query: async () => [...groups.values()].filter((g) => [...tabs.values()].some((t) => t.groupId === g.id)).map((g) => ({ ...g })),
    update: async (id: number, p: any) => {
      updates.push({ id, ...p })
      Object.assign(groups.get(id)!, p)
    },
    onUpdated: hub(),
  },
}
;(globalThis as any).chrome = chrome
const { setBrowser } = await import('../../extension/browser.js')
const mod: any = await import('../../extension/sessions.js')
const { beginCall, endCall, joinGroup, admit, listTabs, tracksTabIds, setTask, closeSession, closeGroup, reopen, sweepOrphans } = mod

let sid = 0
const fresh = () => `s${++sid}`
const open = (windowId = 1, groupId = -1) => {
  const t = { id: nextTab++, windowId, groupId }
  tabs.set(t.id, t)
  return t
}

beforeEach(() => {
  grouped.length = 0
  removed.length = 0
  created.length = 0
})
const userGroup = (title: string, color: string, windowId = 1) => {
  const id = nextGroup++
  groups.set(id, { id, title, color, windowId })
  const t = open(windowId, id)
  return { id, tab: t.id }
}
const alive = (id: number) => tabs.has(id)

describe('Arc：清单模式', () => {
  beforeEach(async () => setBrowser('arc'))

  test('开会话：新开空白页当主标签，从不调 chrome.tabs.group', async () => {
    const s = await beginCall(fresh())
    endCall(s)
    expect(tracksTabIds(s)).toBe(true)
    expect(s.groupId).toBe(-1)
    expect(s.tabIds).toEqual([s.mainTabId])
    expect(tabs.has(s.mainTabId)).toBe(true)
    expect(grouped).toHaveLength(0)
    expect(store.browser).toBe('arc')
  })

  test('joinGroup 记进清单；admit 只放行清单里的标签', async () => {
    const s = await beginCall(fresh())
    const t = open()
    await joinGroup(s, t.id)
    expect(s.tabIds).toEqual([s.mainTabId, t.id])
    await admit(s, t.id)
    const other = open()
    expect(admit(s, other.id)).rejects.toMatchObject({ code: 'tab_outside_group' })
    expect((await listTabs(s)).map((x: any) => x.id)).toEqual([s.mainTabId, t.id])
    expect(grouped).toHaveLength(0)
    endCall(s)
  })

  test('不在清单里的无组标签不会被当成本会话的（不能按 groupId -1 查）', async () => {
    const s = await beginCall(fresh())
    open() // 用户自己的无组标签
    expect((await listTabs(s)).map((x: any) => x.id)).toEqual([s.mainTabId])
    endCall(s)
  })

  test('会话标签里开出的新标签自动并入；关掉的标签从清单划掉', async () => {
    const s = await beginCall(fresh())
    const child = open()
    await onCreated.fire({ id: child.id, openerTabId: s.mainTabId })
    expect(s.tabIds).toContain(child.id)
    tabs.delete(child.id)
    await onRemoved.fire(child.id)
    expect(s.tabIds).not.toContain(child.id)
    endCall(s)
  })

  test('主标签被关：清单里还有就接着用，都没了再新开', async () => {
    const s = await beginCall(fresh())
    endCall(s)
    const extra = open()
    await joinGroup(s, extra.id)
    tabs.delete(s.mainTabId)
    const s2 = await beginCall(s.id)
    expect(s2.mainTabId).toBe(extra.id)
    endCall(s2)
    tabs.delete(extra.id)
    const s3 = await beginCall(s.id)
    expect(tabs.has(s3.mainTabId)).toBe(true)
    expect(s3.tabIds).toEqual([s3.mainTabId])
    endCall(s3)
  })
})

describe('Chrome：组模式', () => {
  beforeEach(async () => setBrowser('chrome'))

  test.each(['chrome', 'dia'])('%s：开会话建标签组，joinGroup 入组', async (kind) => {
    await setBrowser(kind)
    const s = await beginCall(fresh())
    expect(tracksTabIds(s)).toBe(false)
    expect(s.groupId).toBeGreaterThan(0)
    expect(grouped).toHaveLength(1)
    const t = open()
    await joinGroup(s, t.id)
    expect(grouped[1]).toEqual({ tabIds: [t.id], groupId: s.groupId })
    await admit(s, t.id)
    endCall(s)
  })

  test('浏览器没有 chrome.tabGroups → 不论报的是谁都走清单模式', async () => {
    const saved = chrome.tabGroups
    delete chrome.tabGroups
    try {
      await setBrowser('chrome')
      const s = await beginCall(fresh())
      expect(tracksTabIds(s)).toBe(true)
      expect(grouped).toHaveLength(0)
      endCall(s)
    } finally {
      chrome.tabGroups = saved
    }
  })
})

describe('标签组显示名', () => {
  beforeEach(async () => setBrowser('chrome'))
  const key = (dir: string, h = Math.random().toString(16).slice(2, 10).padEnd(8, '0')) => `claude-code-${h}@${dir}`
  const lastTitle = () => updates.filter((u) => u.title !== undefined).at(-1)?.title

  test('显示名是目录名，随机后缀不进标题；内部 key 不变', async () => {
    const id = key('proj', 'a1b2c3d4')
    const s = await beginCall(id)
    expect(s.id).toBe(id)
    expect(s.name).toBe('proj')
    expect(store.sessions[id].name).toBe('proj')
    await endCallAndSync(s)
    expect(lastTitle()).toBe('✅ proj')
    expect(lastTitle()).not.toContain('a1b2c3d4')
    await closeSession(id)
  })

  test('旧格式 key（没有 @目录）退回用整个 key', async () => {
    const s = await beginCall('legacy-1')
    expect(s.name).toBe('legacy-1')
    await closeSession('legacy-1')
  })

  test('只有重名时才加后缀；关掉后名字释放', async () => {
    const a = await beginCall(key('dup'))
    const b = await beginCall(key('dup'))
    const c = await beginCall(key('dup'))
    const other = await beginCall(key('solo'))
    expect([a.name, b.name, c.name, other.name]).toEqual(['dup', 'dup·2', 'dup·3', 'solo'])
    await closeSession(b.id)
    const d = await beginCall(key('dup'))
    expect(d.name).toBe('dup·2')
    for (const s of [a, c, d, other]) await closeSession(s.id)
  })

  test('setTask：标题带任务名；清空后去掉；超长截断', async () => {
    const s = await beginCall(key('proj'))
    await setTask(s, '  修登录  ')
    expect(lastTitle()).toBe('⌛ proj · 修登录')
    await setTask(s, 'x'.repeat(100))
    expect(lastTitle()).toBe(`⌛ proj · ${'x'.repeat(40)}`)
    await setTask(s, '')
    expect(lastTitle()).toBe('⌛ proj')
    await closeSession(s.id)
  })

  test('任务名随会话存盘', async () => {
    const s = await beginCall(key('proj'))
    await setTask(s, '写文档')
    expect(store.sessions[s.id].task).toBe('写文档')
    await closeSession(s.id)
  })
})

// 空闲计时器要等 20s；测试里直接触发一次同步：用 setTask 的同名空串路径不行，改为设任务再清掉
async function endCallAndSync(s: any) {
  endCall(s)
  await setTask(s, 'tmp')
  await setTask(s, '')
}

describe('会话结束：关掉整个组', () => {
  beforeEach(async () => setBrowser('chrome'))

  test('closeSession：先跑收尾钩子（标签还在），再关掉组里全部标签，组随之消失', async () => {
    const s = await beginCall(fresh())
    const extra = open()
    await joinGroup(s, extra.id)
    endCall(s)
    open() // 窗口里还有用户自己的标签
    const seen: any[] = []
    mod.sessionClosedHooks.push((ids: number[], sid: string) => void seen.push({ ids: [...ids].sort(), sid, alive: ids.every(alive) }))
    created.length = 0
    try {
      await closeSession(s.id)
    } finally {
      mod.sessionClosedHooks.pop()
    }
    expect(seen).toEqual([{ ids: [s.mainTabId, extra.id].sort(), sid: s.id, alive: true }])
    expect(alive(s.mainTabId) || alive(extra.id)).toBe(false)
    expect((await chrome.tabGroups.query({})).some((g: any) => g.id === s.groupId)).toBe(false)
    expect(created).toHaveLength(0) // 窗口里还有别的标签，不用补新标签页
    expect(store.sessions[s.id]).toBeUndefined()
  })

  test('会话标签是某窗口的全部标签：先在该窗口开一个普通新标签页（不入组、激活），窗口不会被关', async () => {
    const s = await beginCall(fresh())
    endCall(s)
    const w = 50 + sid
    tabs.get(s.mainTabId)!.windowId = w
    await closeSession(s.id)
    expect(created.at(-1)).toEqual({ windowId: w, active: true })
    const left = [...tabs.values()].filter((t) => t.windowId === w)
    expect(left).toHaveLength(1)
    expect(left[0].groupId).toBe(-1)
  })

  test('Arc（清单模式）：关掉清单里的标签，不碰别的无组标签', async () => {
    await setBrowser('arc')
    const s = await beginCall(fresh())
    const child = open()
    await joinGroup(s, child.id)
    endCall(s)
    const mine = open()
    await closeSession(s.id)
    expect(alive(s.mainTabId) || alive(child.id)).toBe(false)
    expect(alive(mine.id)).toBe(true)
  })

  test('closeGroup（tabs_close_group）：关掉组内标签，会话仍在；只看不用标签的调用不补空白页', async () => {
    const s = await beginCall(fresh())
    const main = s.mainTabId
    endCall(s)
    const r = await closeGroup(s.id)
    expect(r).toEqual({ closedTabIds: [main] })
    expect(alive(main)).toBe(false)
    const s2 = await beginCall(s.id, { lazy: true })
    expect(s2).toBe(s)
    expect([s2.groupId, s2.mainTabId]).toEqual([-1, -1])
    expect(await listTabs(s2)).toEqual([])
    endCall(s2)
    expect(store.sessions[s.id]).toMatchObject({ emptied: true, groupId: -1, mainTabId: -1 })
  })

  test('closeGroup：会话不存在时返回空清单', async () => {
    expect(await closeGroup('nope')).toEqual({ closedTabIds: [] })
  })
})

describe('空组规则：关掉最后一个标签后不自动补空白页', () => {
  beforeEach(async () => setBrowser('chrome'))

  test('组里最后一个标签被关：lazy 调用保持为空，组不复活', async () => {
    const s = await beginCall(fresh())
    endCall(s)
    tabs.delete(s.mainTabId)
    const n = tabs.size
    const s2 = await beginCall(s.id, { lazy: true })
    expect(tabs.size).toBe(n)
    expect(s2.groupId).toBe(-1)
    expect(await listTabs(s2)).toEqual([])
    endCall(s2)
  })

  test('组已空时 admit 不放行任何无组标签', async () => {
    const s = await beginCall(fresh())
    endCall(s)
    tabs.delete(s.mainTabId)
    endCall(await beginCall(s.id, { lazy: true }))
    const stray = open()
    expect(admit(s, stray.id)).rejects.toMatchObject({ code: 'tab_outside_group' })
  })

  test('全新会话即使 lazy 也建组（首次调用照旧给主标签）', async () => {
    const s = await beginCall(fresh(), { lazy: true })
    expect(s.groupId).toBeGreaterThan(0)
    expect(alive(s.mainTabId)).toBe(true)
    endCall(s)
  })

  test('组已空后，非 lazy 调用新开主标签和新组', async () => {
    const s = await beginCall(fresh())
    const oldGroup = s.groupId
    endCall(s)
    await closeGroup(s.id)
    const s2 = await beginCall(s.id)
    expect(alive(s2.mainTabId)).toBe(true)
    expect(s2.groupId).toBeGreaterThan(0)
    expect(s2.groupId).not.toBe(oldGroup)
    expect(s2.emptied).toBe(false)
    endCall(s2)
  })

  test('reopen：组已空时新开主标签并建组，返回主标签 id', async () => {
    const s = await beginCall(fresh())
    endCall(s)
    await closeGroup(s.id)
    const id = await reopen(s)
    expect(id).toBe(s.mainTabId)
    expect(tabs.get(id)!.groupId).toBe(s.groupId)
  })

  test('Arc：清单全关后 lazy 调用不补空白页', async () => {
    await setBrowser('arc')
    const s = await beginCall(fresh())
    endCall(s)
    tabs.delete(s.mainTabId)
    const n = tabs.size
    const s2 = await beginCall(s.id, { lazy: true })
    expect(tabs.size).toBe(n)
    expect(s2.tabIds).toEqual([])
    endCall(s2)
  })
})

describe('孤儿组清理', () => {
  beforeEach(async () => setBrowser('chrome'))

  test('只关「⌛/✅ + 登记过的文字 + 同色」且不属于存活会话的组；用户的组不碰', async () => {
    const live = await beginCall(`claude-code-0000000a@orph`)
    endCall(live)
    const label = 'orph'
    expect(Object.keys(local.ownedGroups)).toContain(`${label}|${live.color}`)
    const orphan = userGroup(`✅ ${label}`, live.color) // 比如浏览器重启后恢复的旧组：新 id，同标题同色
    const orphanBusy = userGroup(`⌛ ${label}`, live.color)
    const otherColor = userGroup(`✅ ${label}`, live.color === 'blue' ? 'red' : 'blue')
    const plain = userGroup(label, live.color) // 没有状态前缀
    const unknown = userGroup('✅ never-registered', live.color)
    const user = userGroup('Work', 'grey')
    expect(await sweepOrphans()).toBe(2)
    expect([orphan.tab, orphanBusy.tab].some(alive)).toBe(false)
    for (const g of [otherColor, plain, unknown, user]) expect(alive(g.tab)).toBe(true)
    expect(alive(live.mainTabId)).toBe(true) // 存活会话的组不动
    await closeSession(live.id)
  })

  test('会话正常关闭后撤销登记：同名的用户组之后不会被当成孤儿', async () => {
    const s = await beginCall(`claude-code-0000000b@gone`)
    endCall(s)
    const color = s.color
    await closeSession(s.id)
    expect(Object.keys(local.ownedGroups)).not.toContain(`gone|${color}`)
    const g = userGroup('✅ gone', color)
    expect(await sweepOrphans()).toBe(0)
    expect(alive(g.tab)).toBe(true)
  })

  test('Arc 不调用任何 chrome.tabGroups 接口', async () => {
    await setBrowser('arc')
    const q = chrome.tabGroups.query
    let called = 0
    chrome.tabGroups.query = async () => (called++, [])
    try {
      expect(await sweepOrphans()).toBe(0)
    } finally {
      chrome.tabGroups.query = q
    }
    expect(called).toBe(0)
  })
})

describe('默认任务名（server 给的会话标题）', () => {
  beforeEach(async () => setBrowser('chrome'))
  const lastTitle = () => updates.filter((u) => u.title !== undefined).at(-1)?.title

  test('没设过任务名：默认名生效；agent 设过后默认名不再覆盖', async () => {
    const s = await beginCall(`claude-code-0000000c@dflt`)
    await setTask(s, 'Fix login flow', false)
    expect(lastTitle()).toBe('⌛ dflt · Fix login flow')
    await setTask(s, 'my task')
    await setTask(s, 'Other title', false)
    expect(lastTitle()).toBe('⌛ dflt · my task')
    expect(store.sessions[s.id]).toMatchObject({ task: 'my task', taskByAgent: true })
    endCall(s)
    await closeSession(s.id)
  })
})
