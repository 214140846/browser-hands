// 会话 ↔ 标签组。一切建组/改组都排进会话自己的 serial 队列；靠 Chrome 事件自愈，不轮询。
// 不支持标签组的浏览器退到「清单模式」：会话自己记 tabIds，不碰任何 tabGroups 接口。
// 整个浏览器都走清单模式的判据只有两条，都不靠猜：没有 chrome.tabGroups；或 host 报告拉起它的是 Arc（Arc 有这个接口，但 chrome.tabs.group 永不返回）。
// 另外 Dia 上单个会话可能中途转成清单模式，见 groupInto。
import { browserKind } from './browser.js'
import { API_LIMIT_MS, api, createTab, createWindow, getTab, limited } from './limits.js'

const COLORS = ['blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']
const IDLE_MS = 20000
const OWNED_MAX = 100 // 本工具建过的组的登记上限（按最近使用保留）
const GONE_POLL_MS = 100
const GONE_WAIT_MS = 1000 // tabs.remove 返回之后，标签最多还能查到多久

const sessions = new Map() // sessionId -> {name, task, taskByAgent, groupId, mainTabId, color, windowId, ownWindowId?, emptied, tabIds?, kept?, running, timer}；tabIds 只在清单模式有，ownWindowId 只在会话自己开了窗口时有，kept = 组里有拒绝过关闭的标签（syncGroup 现查）
let nextColor = 0
let loaded
// 本工具建过的组：`<标签文字>|<颜色>` -> 最近使用时间。存 storage.local（浏览器重启后还在），孤儿清理只认这里登记过的组
let owned = {}
export const sessionClosedHooks = [] // (tabIds, sessionId) => void；调试器模块接在这里解除挂载

function load() {
  const read = () => Promise.all([chrome.storage.session.get(['sessions', 'nextColor']), chrome.storage.local.get(['ownedGroups', 'askedToClose', 'askedSince'])])
  return (loaded ??= limited('chrome.storage', read).then(async ([r, l]) => {
    for (const [k, v] of Object.entries(r.sessions ?? {})) sessions.set(k, { ...v, id: k, running: 0, timer: null })
    nextColor = r.nextColor ?? 0
    owned = l.ownedGroups ?? {}
    asked = l.askedToClose ?? {}
    askedSince = l.askedSince ?? Date.now()
    if (l.askedSince !== undefined) return
    // 刚从不记名单的旧版升级上来：现在组里的标签，框可能正开着，全当成问过。以后靠登记时间认不准：同名同色的新会话会把时间刷新
    for (const t of await api.tabs.query({}).catch(() => [])) if (t.groupId >= 0) asked[t.id] ??= false
    await limited('chrome.storage.local.set', () => chrome.storage.local.set({ askedToClose: asked, askedSince })).catch(() => {})
  }).catch((e) => {
    loaded = undefined // 下次调用再读，不能一次失败就永远坏掉
    throw e
  }))
}

function save() {
  const out = {}
  for (const [k, s] of sessions) {
    out[k] = { name: s.name, task: s.task, taskByAgent: s.taskByAgent, groupId: s.groupId, mainTabId: s.mainTabId, color: s.color, windowId: s.windowId, emptied: s.emptied }
    if (s.tabIds) out[k].tabIds = s.tabIds
    if (s.ownWindowId !== undefined) out[k].ownWindowId = s.ownWindowId
  }
  return limited('chrome.storage.session.set', () => chrome.storage.session.set({ sessions: out, nextColor }))
}

// ---------- 本工具建过的组（登记表） ----------
const ownKey = (label, color) => `${label}|${color}`
function remember(s) {
  if (s.kept) return // 不登记，孤儿清理就不会关它
  const k = ownKey(labelOf(s), s.color)
  if (owned[k] !== undefined && Date.now() - owned[k] < 60000) return
  owned[k] = Date.now()
  const keep = Object.entries(owned).sort((a, b) => b[1] - a[1]).slice(0, OWNED_MAX)
  owned = Object.fromEntries(keep)
  return limited('chrome.storage.local.set', () => chrome.storage.local.set({ ownedGroups: owned })).catch(() => {})
}
const forget = (s) => forgetKey(ownKey(labelOf(s), s.color), s)
function forgetKey(k, owner) {
  if (!(k in owned)) return
  // 别的存活会话还在用同样的文字和颜色时保留
  if ([...sessions.values()].some((x) => x !== owner && ownKey(labelOf(x), x.color) === k)) return
  delete owned[k]
  return limited('chrome.storage.local.set', () => chrome.storage.local.set({ ownedGroups: owned })).catch(() => {})
}

// 每个会话一条队列：浏览器不回某个会话的分组调用时，不拖住别的会话
function serial(owner, fn) {
  const p = (owner.queue ?? Promise.resolve()).then(fn)
  owner.queue = p.catch(() => {})
  return p
}
// 关标签另走一条全局队列：两个会话同时关同一个窗口里的标签时，都会以为对方的标签还在，结果把窗口关没了
const closing = {}

const labelOf = (s) => `${s.name}${s.task ? ` · ${s.task}` : ''}`
// ❗ = 组里有拒绝过关闭的标签。它不匹配 STATUS_RE，别的会话登记了同样的文字和颜色时，孤儿清理也不会误关
const KEPT = '❗'
const titleOf = (s) => `${s.kept ? KEPT : s.running > 0 ? '⌛' : '✅'} ${labelOf(s)}`
const STATUS_RE = /^(?:⌛|✅) (.+)$/su

// 显示名：会话 key 形如 `<客户端>-<8位hex>@<目录名>`，取 @ 后的目录名；没有 @（旧格式）就用整个 key。
// 与另一个存活会话重名时，后来的加 `·2`、`·3`…（取最小的空位）。
const baseOf = (id) => {
  const m = /-[0-9a-f]{8}@(.+)$/.exec(id)
  return m ? m[1] : id
}
function uniqueName(base) {
  const taken = new Set([...sessions.values()].map((s) => s.name))
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) if (!taken.has(`${base}·${n}`)) return `${base}·${n}`
}
const cleanTask = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)

// tabs_context_mcp 的 session_name：设为任务名并刷新标签组标题；空串清除。
// byAgent 为 false 表示 server 给的默认名（会话标题或会话短码）：agent 自己设过任务名后不再被默认名覆盖
export function setTask(s, name, byAgent = true) {
  if (!byAgent && s.taskByAgent) return Promise.resolve()
  const task = cleanTask(name)
  if (byAgent) s.taskByAgent = true
  if (task === (s.task ?? '')) return Promise.resolve()
  s.task = task
  return serial(s, async () => {
    await syncGroup(s).catch(() => {})
    await save()
  })
}
export const tracksTabIds = (s) => Array.isArray(s.tabIds)
const listed = tracksTabIds
const groupsUnusable = async () => !chrome.tabGroups || (await browserKind()) === 'arc'

async function retryDrag(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (i >= 3 || !/dragging/i.test(String(e?.message))) throw e
      await new Promise((r) => setTimeout(r, 1000)) // Chrome 正在拖拽标签，只在这种报错时等 1 秒再试
    }
  }
}

// ---------- 标签组接口的保护 ----------
// 有的浏览器会让扩展看到 0×0 的空壳窗口（Dia 的窗口正显示别的 space 时，2026-12 实测）：对它建组、查组永不返回，
// 而 tabGroups.query({})、tabGroups.get 要翻遍所有窗口，也跟着永不返回。所以不碰空壳窗口，查组只问标签所在的那个窗口。
const RENAME_WAIT_MS = 1000
const RENAME_RETRY_MS = 30000

const isShell = (w) => w.width === 0 && w.height === 0

// 组里还有没有标签、在哪个窗口。tabs.query 不受空壳窗口影响；组空了浏览器会自己删掉它
const groupTab = async (groupId) => (groupId >= 0 ? (await api.tabs.query({ groupId }))[0] : undefined)

const groupTabs = (arg) => retryDrag(() => api.tabs.group(arg))

// 分组并记下组 id。浏览器不回分组调用，或 Dia 的窗口正显示别的 space（分组一律报错）时，标签本身是好的：会话改走清单模式，不让调用失败
async function groupInto(s, arg) {
  try {
    s.groupId = await groupTabs(arg)
  } catch (e) {
    const id = arg.tabIds[0]
    if ((e?.code !== 'browser_timeout' && (await browserKind()) !== 'dia') || !(await getTab(id))) throw e
    const had = await listTabs(s) // 列不出来就失败，会话保持原样；当成没有会丢掉原来的标签
    await forget(s) // 旧组还留在界面上；撤销登记，免得孤儿清理把它当遗留组关掉
    s.tabIds = [...new Set([...had.map((t) => t.id), id])]
    s.groupId = -1
  }
}

// 会话的新主标签：默认在当前窗口开一个空白页；newWindow 时开一个不抢焦点的新窗口，用它自带的标签
async function openMain(s, newWindow) {
  let t
  if (newWindow) {
    const w = await createWindow({ url: 'about:blank', focused: false })
    t = w.tabs?.[0] ?? (await api.tabs.query({ windowId: w.id }))[0]
    s.ownWindowId = w.id
  } else t = await createTab({ windowId: await pickWindow(), active: false, url: 'about:blank' })
  s.mainTabId = t.id
  s.windowId = t.windowId
  s.emptied = false
}

async function pickWindow() {
  const last = await api.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null)
  if (last && !isShell(last)) return last.id
  const all = await api.windows.getAll({ windowTypes: ['normal'] })
  return (all.find((w) => !isShell(w)) ?? last ?? all[0])?.id
}

async function syncGroup(s) {
  if (listed(s) || s.groupId < 0) return
  const inGroup = await api.tabs.query({ groupId: s.groupId })
  if (!inGroup.length) return
  const g = (await api.tabGroups.query({ windowId: inGroup[0].windowId })).find((x) => x.id === s.groupId)
  if (!g) return
  s.kept = inGroup.some((t) => refused(t.id))
  const title = titleOf(s)
  await remember(s)
  if (g.title === title && g.color === s.color) return
  // 改名也可能不返回。名字只是给人看的：最多等 RENAME_WAIT_MS，上一次还没返回时隔一阵再试
  if (s.renamingSince && Date.now() - s.renamingSince < RENAME_RETRY_MS) return
  const since = (s.renamingSince = Date.now())
  const job = Promise.resolve(chrome.tabGroups.update(s.groupId, { title, color: s.color }))
  const settle = () => {
    if (s.renamingSince === since) s.renamingSince = undefined
  }
  job.then(settle, settle)
  await limited('chrome.tabGroups.update', () => job, RENAME_WAIT_MS)
}

async function aliveTabs(ids) {
  const tabs = []
  for (const id of new Set(ids)) {
    if (id < 0) continue
    const t = await getTab(id)
    if (t) tabs.push(t)
  }
  return tabs
}

// 会话还没有过标签：一定新建。有过、已全关：lazy 调用保持为空（不补空白页），其他调用再新建
const keepEmpty = (s, lazy) => lazy && (s.emptied || s.mainTabId >= 0)
function markEmpty(s) {
  s.emptied = true
  s.mainTabId = -1
  if (listed(s)) s.tabIds = []
  else s.groupId = -1
}

async function repairGroup(s, lazy, newWindow) {
  const main = s.mainTabId >= 0 ? await getTab(s.mainTabId) : null
  if (main && s.groupId >= 0 && main.groupId === s.groupId) {
    // 正常
  } else if (main) {
    // 主标签被拖出组：老组还在就归队，否则重建
    const old = await groupTab(s.groupId)
    s.windowId = main.windowId
    await groupInto(s, old ? { tabIds: [main.id], groupId: s.groupId } : { tabIds: [main.id] })
  } else {
    const rest = s.groupId >= 0 ? await api.tabs.query({ groupId: s.groupId }) : []
    if (rest.length) {
      s.mainTabId = rest[0].id // 主标签被关但组里还有别的，接着用
      s.windowId = rest[0].windowId
    } else if (keepEmpty(s, lazy)) {
      markEmpty(s)
      return
    } else {
      await openMain(s, newWindow)
      await groupInto(s, { tabIds: [s.mainTabId], createProperties: { windowId: s.windowId } })
    }
  }
  await syncGroup(s).catch(() => {}) // 组名、颜色改不了不影响干活
}

// 清单模式：只认 s.tabIds 里还活着的标签；全没了就新开一个空白页当主标签
async function repairList(s, lazy, newWindow) {
  s.groupId = -1
  const tabs = await aliveTabs([s.mainTabId, ...(s.tabIds ?? [])])
  s.tabIds = tabs.map((t) => t.id)
  const main = tabs.find((t) => t.id === s.mainTabId) ?? tabs[0]
  if (main) {
    s.mainTabId = main.id
    s.windowId = main.windowId
    return
  }
  if (keepEmpty(s, lazy)) return markEmpty(s)
  await openMain(s, newWindow)
  s.tabIds = [s.mainTabId]
}

async function repair(s, lazy, newWindow) {
  if (newWindow && (await sessionTabs(s)).length)
    throw Object.assign(new Error('new_window only works while the session has no tabs. Call tabs_close_group first, then try again. If a tab cannot be closed, use tabs_create_mcp instead: it opens a tab next to it.'), { code: 'invalid_params' })
  return listed(s) || (await groupsUnusable()) ? repairList(s, lazy, newWindow) : repairGroup(s, lazy, newWindow)
}

// 一次调用的开头/结尾：开头保证组存在并标 ⌛，结尾空闲计时后标 ✅。
// lazy：会话的标签已全关时不补空白页（tabs_context_mcp 等只看不用标签的调用）
// newWindow：会话还没有标签时，主标签开在新窗口里；已有标签则报错
export async function beginCall(sessionId, { lazy = false, newWindow = false } = {}) {
  await load()
  let s = sessions.get(sessionId)
  if (!s) {
    s = { id: sessionId, name: uniqueName(baseOf(sessionId)), task: '', taskByAgent: false, groupId: -1, mainTabId: -1, color: COLORS[nextColor++ % COLORS.length], windowId: -1, emptied: false, running: 0, timer: null }
    sessions.set(sessionId, s)
  }
  s.running++
  clearTimeout(s.timer)
  try {
    await serial(s, async () => {
      await repair(s, lazy, newWindow)
      await save()
    })
  } catch (e) {
    endCall(s)
    throw e
  }
  return s
}

export function endCall(s) {
  s.running--
  if (s.running > 0) return
  s.timer = setTimeout(() => {
    if (s.running === 0) serial(s, () => syncGroup(s)).catch(() => {})
  }, IDLE_MS)
}

export async function listTabs(s) {
  if (listed(s)) return aliveTabs(s.tabIds)
  if (s.groupId < 0) return [] // 组已关：不能按 groupId -1 查（那是所有无组标签）
  return api.tabs.query({ groupId: s.groupId })
}

// 会话的标签已全关时（tabs_create_mcp 用）：照首次调用的规则新开主标签和组，返回主标签 id
export function reopen(s) {
  return serial(s, async () => {
    await repair(s, false)
    await save()
    return s.mainTabId
  })
}

export function joinGroup(s, tabId) {
  return serial(s, async () => {
    // 等到它入组时会话已经结束：没人再会关它，现在就关掉
    if (sessions.get(s.id) !== s) return void (await closeTab(tabId))
    if (!listed(s)) {
      await groupInto(s, { tabIds: [tabId], groupId: s.groupId })
      if (!listed(s)) return
    } else if (!s.tabIds.includes(tabId)) s.tabIds.push(tabId)
    await save()
  })
}

// 准入：标签必须在本会话组里（清单模式：在本会话的标签清单里）
export async function admit(s, tabId) {
  if (listed(s)) {
    if (s.tabIds.includes(tabId) && (await getTab(tabId))) return
  } else {
    const t = await getTab(tabId)
    if (t && s.groupId >= 0 && t.groupId === s.groupId) return
  }
  const ids = (await listTabs(s)).map((x) => x.id)
  throw Object.assign(new Error(`Tab ${tabId} is not in this session's tab group. Usable tabIds: [${ids.join(', ')}]`), { code: 'tab_outside_group' })
}

export const resolveTabId = (params, s) => params.tabId ?? s.mainTabId

// 会话要负责关掉的标签。组模式下还没有组时，主标签可能已经开出来、只是没进成组
const sessionTabs = async (s) =>
  listed(s) ? aliveTabs(s.tabIds) : s.groupId >= 0 ? api.tabs.query({ groupId: s.groupId }) : aliveTabs([s.mainTabId])

// ---------- 关标签 ----------
// 页面弹「离开此页？」时标签关不掉。那个框没人答时再发一次关闭请求，浏览器就直接关掉标签，没保存的内容全丢。
// 所以发请求之前先记下编号，标签消失才划掉。自动收尾（会话结束、孤儿清理、迟到的标签）一律跳过名单里的；
// agent 关整组（tabs_close_group）也跳过：收尾照常要调它，不等于要丢掉内容。
// 只有 agent 已经知道它没关掉、又指名再关它（tabs_close_mcp）时，才发第二次
let asked = {} // tabId -> agent 知不知道它没关掉。存 storage.local：扩展重新加载后那个框还开着
let askedSince = 0 // 从什么时候起有这份名单。之前登记的组是旧版留下的，不知道问没问过
const asking = new Map() // tabId -> 还在等结果的那次请求
const saveAsked = () => limited('chrome.storage.local.set', () => chrome.storage.local.set({ askedToClose: asked })).catch(() => {})
const wasAsked = (id) => id in asked
const refused = (id) => wasAsked(id) && !asking.has(id)

/** 标签关掉了，或页面已经换掉了：之后可以照常关 */
async function dropAsked(tabId) {
  if (!wasAsked(tabId)) return
  delete asked[tabId]
  await saveAsked()
}
/** agent 此刻知道哪些没关掉。dispatch 收到调用时就拍下，传给 closeOwnTab */
export const knownOpen = () => new Set(Object.keys(asked).filter((id) => asked[id]).map(Number))
/** 「没关掉」的结果确实送出去了，才算 agent 知道 */
export function tellOpen(ids) {
  for (const id of ids) if (wasAsked(id)) asked[id] = true
  saveAsked()
}

// 查不到才算关掉；还在，或浏览器没回话，都不算
const isGone = (id) => getTab(id).then((t) => !t, () => false)
async function goneWithin(id, ms) {
  let over = ms <= 0
  const timer = setTimeout(() => (over = true), ms)
  try {
    for (;;) {
      if (await isGone(id)) return true
      if (over) return false
      await new Promise((r) => setTimeout(r, GONE_POLL_MS))
    }
  } finally {
    clearTimeout(timer)
  }
}

// 关一个标签，所有关标签都走这里。问过的不再问，只看它还在不在；again 为真（agent 知道、还要关）才再问。
// 给了 windowId 就连窗口一起关，否则只关标签：两种只能发一种，都发就是问了两次。
// 返回 { gone: 真没了, error?: 浏览器直接退回请求时的报错 }。同一标签上一次还在等，就共用那次的结果
function closeTab(id, { windowId, again } = {}) {
  const already = asking.get(id)
  if (already) return already
  if (wasAsked(id) && !again) return isGone(id).then((gone) => ({ gone }))
  const answer = (p) => p.then(() => ({ ok: true }), (e) => (e?.code === 'browser_timeout' ? {} : { error: e }))
  const job = (async () => {
    const first = !wasAsked(id)
    if (first) {
      asked[id] = false
      await saveAsked()
    }
    const win = windowId === undefined ? undefined : await answer(api.windows.remove(windowId))
    const viaWindow = win && !win.error
    const r = viaWindow ? win : await answer(retryDrag(() => api.tabs.remove(id)))
    // windows.remove 不等结果就返回，要自己等
    const gone = await goneWithin(id, viaWindow ? API_LIMIT_MS : r.ok ? GONE_WAIT_MS : 0)
    if (gone || (r.error && first)) await dropAsked(id) // 被浏览器直接退回的，等于没问过
    return { gone, error: gone ? undefined : r.error }
  })().finally(() => asking.delete(id))
  asking.set(id, job)
  return job
}

// 关掉一批标签。某个窗口的标签会被全部关掉时，先在该窗口开一个普通新标签页（不入组）：
// 窗口关了在 Windows / Linux 上可能让整个浏览器退出。会话自己开的窗口（ownWindowId）里没有别的标签时整个关掉，
// 除非它是最后一个窗口。要直接关窗口：Dia 关掉窗口里最后一个标签后会自己补一个新标签页，窗口关不掉。
// 返回 closed（真没了的）和 left（还在或查不到的）
async function closeTabs(tabs, ownWindowId) {
  const todo = tabs.filter((t) => !refused(t.id))
  const byWindow = new Map()
  for (const t of todo) byWindow.set(t.windowId, [...(byWindow.get(t.windowId) ?? []), t.id])
  let last // 自己开的窗口里留到最后、连窗口一起关的那个。问过的不行：框已经开着，windows.remove 对它不起作用
  for (const [windowId, ids] of byWindow) {
    const all = await api.tabs.query({ windowId }).catch(() => null)
    // 查不到时也开一个：多一个空标签，好过把用户的窗口关没。放在后台，不切走用户正看的标签
    if (!all) {
      await api.tabs.create({ windowId, active: false }).catch(() => {})
      continue
    }
    if (!all.length || !all.every((t) => ids.includes(t.id))) continue
    const own = windowId === ownWindowId && (await api.windows.getAll({ windowTypes: ['normal'] }).catch(() => [])).length > 1
    if (own) last = ids.find((id) => !wasAsked(id))
    else await api.tabs.create({ windowId, active: true }).catch(() => {})
  }
  const gone = new Set()
  const close = async (id, windowId) => (await closeTab(id, { windowId })).gone && gone.add(id)
  await Promise.all(todo.filter((t) => t.id !== last).map((t) => close(t.id)))
  if (last !== undefined) {
    // 前面的可能没关掉，用户也可能刚在这个窗口里开了标签：只剩它自己时才关窗口
    const rest = await api.tabs.query({ windowId: ownWindowId }).catch(() => [])
    await close(last, rest.length === 1 && rest[0].id === last ? ownWindowId : undefined)
  }
  const ids = tabs.map((t) => t.id)
  return { closed: ids.filter((id) => gone.has(id)), left: ids.filter((id) => !gone.has(id)) }
}

// 拒绝关闭的标签留在原来的组里：撤销登记，标题前缀换成 ❗。
// 浏览器重启后标签编号会变，孤儿清理靠这个认出不该关它。以界面上的标题为准：改名可能没成功过，也可能会话已改走清单模式
async function markKept(ids, s) {
  if (await groupsUnusable()) return
  const stay = ids.filter(refused)
  if (!stay.length) return
  const seen = new Set()
  const shells = (await api.windows.getAll({ windowTypes: ['normal'] }).catch(() => [])).filter(isShell).map((w) => w.id)
  for (const id of stay) {
    const tab = await getTab(id).catch(() => null)
    if (!(tab?.groupId >= 0) || seen.has(tab.groupId)) continue
    seen.add(tab.groupId)
    if (shells.includes(tab.windowId)) continue // 空壳窗口里的组查不了也改不了
    const g = (await api.tabGroups.query({ windowId: tab.windowId }).catch(() => [])).find((x) => x.id === tab.groupId)
    const m = STATUS_RE.exec(g?.title ?? '')
    if (!m) continue
    await forgetKey(ownKey(m[1], g.color), s)
    await limited('chrome.tabGroups.update', () => chrome.tabGroups.update(g.id, { title: `${KEPT} ${m[1]}` }), RENAME_WAIT_MS).catch(() => {})
  }
}

// 关掉会话的一个标签（tabs_close_mcp），返回关掉没有。known 见 knownOpen
export async function closeOwnTab(s, tabId, known) {
  const { gone, error } = await closeTab(tabId, { again: known?.has(tabId) })
  if (error) throw error
  if (!gone) await serial(s, () => markKept([tabId], s))
  return gone
}

// 关掉会话的整个标签组（tabs_close_group）：会话还在，之后要用标签的调用会新开一个组。
// 没关掉的标签（openTabIds）仍归本会话：能接着操作，也能用 tabs_close_mcp 指名再关
export async function closeGroup(sessionId) {
  await load()
  const s = sessions.get(sessionId)
  if (!s) return { closedTabIds: [] }
  return serial(s, async () => {
    const tabs = await sessionTabs(s)
    const { closed, left } = await serial(closing, () => closeTabs(tabs, s.ownWindowId))
    if (!left.length) {
      await forget(s)
      markEmpty(s)
    }
    await markKept(left, s)
    await save()
    return { closedTabIds: closed, ...(left.length && { openTabIds: left }) }
  })
}

// MCP 断开（host 发 session_closed）：先跑各模块的收尾钩子（解除调试器等），再关掉会话的全部标签，组随之消失。
// 拒绝过关闭的不再关，留给用户
export async function closeSession(sessionId) {
  await load()
  const s = sessions.get(sessionId)
  if (!s) return {}
  clearTimeout(s.timer)
  s.running = 0
  // 列不出标签（浏览器没回话）：照样结束会话。清单模式按记着的编号关；组模式保留登记，留给下次启动的孤儿清理
  const list = async () => {
    const found = await sessionTabs(s).catch(() => null)
    return { found, tabs: found ?? (s.tabIds ?? []).map((id) => ({ id, windowId: s.windowId })) }
  }
  const ids = (await list()).tabs.map((t) => t.id)
  for (const h of sessionClosedHooks) {
    try {
      await h(ids, sessionId)
    } catch {}
  }
  await serial(s, async () => {
    // 排到自己时再列一次：前面排着的可能正在开标签，刚才还没有它
    const { found, tabs } = await list()
    sessions.delete(sessionId)
    const { left } = await serial(closing, () => closeTabs(tabs, s.ownWindowId))
    await markKept(left, s)
    // 浏览器直接退回请求的（比如用户正在拖标签）没问过页面：留着登记，下次启动时的孤儿清理再关
    if (found && left.every(refused)) await forget(s)
    await save()
  })
  return {}
}

// 启动时清理孤儿组：标题是「⌛/✅ + 登记过的文字」、颜色也对得上、又不属于任何存活会话的组，关掉它的标签。
// 用户自己的组不在登记表里，不会被碰；Arc 不支持标签组，跳过。返回关掉的组数
export async function sweepOrphans() {
  await load()
  // 浏览器重启后标签编号全换了，旧的划掉
  for (const id of Object.keys(asked).map(Number)) if (await isGone(id)) await dropAsked(id)
  if (await groupsUnusable()) return 0
  return serial(closing, async () => {
    let closed = 0
    const kept = []
    const wins = (await api.windows.getAll({ windowTypes: ['normal'] })).filter((w) => !isShell(w))
    const groups = await Promise.all(wins.map((w) => api.tabGroups.query({ windowId: w.id }).catch(() => [])))
    for (const g of groups.flat()) {
      // 关之前当场查：查组期间别的会话可能刚建好它
      if ([...sessions.values()].some((s) => s.groupId === g.id)) continue
      const m = STATUS_RE.exec(g.title ?? '')
      if (!m || owned[ownKey(m[1], g.color)] === undefined) continue
      const tabs = await api.tabs.query({ groupId: g.id }).catch(() => [])
      // 不记名单的旧版留下的，编号对不上（升级时重启过浏览器）：不知道问没问过，当成都问过，留给用户
      if (owned[ownKey(m[1], g.color)] < askedSince) {
        for (const t of tabs) asked[t.id] ??= false
        await saveAsked()
      }
      const { closed: gone, left } = await closeTabs(tabs)
      if (gone.length && !left.length) closed++
      kept.push(...left)
    }
    await markKept(kept)
    return closed
  })
}

// 状态小窗用：当前所有会话和各自占的标签
export async function listSessions() {
  await load()
  return Promise.all(
    [...sessions].map(async ([id, s]) => {
      const tabs = await sessionTabs(s).catch(() => [])
      return { id, name: s.name, tabs: tabs.map((t) => ({ tabId: t.id, title: t.title ?? '' })) }
    }),
  )
}

// 本会话的标签（组模式看 groupId，清单模式看 tabIds）
export function ownsTab(s, tab) {
  return listed(s) ? s.tabIds.includes(tab.id) : s.groupId >= 0 && tab.groupId === s.groupId
}

// 用户改了组名/颜色 → 改回来（事件驱动）
chrome.tabGroups?.onUpdated.addListener(async (g) => {
  await load()
  for (const s of sessions.values()) {
    if (s.groupId === g.id && (g.title !== titleOf(s) || g.color !== s.color)) serial(s, () => syncGroup(s)).catch(() => {})
  }
})

// 事件只来一次，没回话就再问一次：当成「不是本会话的」，网页弹出的标签就没人管了
const askTab = (id) => getTab(id).catch(() => getTab(id)).catch(() => null)

// 新标签：opener 属于某会话就并入那个会话（事件驱动，不轮询）
chrome.tabs.onCreated.addListener(async (tab) => {
  if (tab.openerTabId === undefined || tab.id === undefined) return
  await load()
  const opener = await askTab(tab.openerTabId)
  if (!opener) return
  const s = [...sessions.values()].find((x) => ownsTab(x, opener))
  if (!s || ownsTab(s, tab)) return
  if (!listed(s)) {
    const cur = await askTab(tab.id)
    if (!cur || cur.groupId === s.groupId) return
  }
  await joinGroup(s, tab.id).catch(() => {})
})

// 标签关了就从清单（清单模式）和问过的名单里划掉
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await load()
  await dropAsked(tabId)
  for (const s of sessions.values()) {
    if (listed(s) && s.tabIds.includes(tabId)) {
      s.tabIds = s.tabIds.filter((id) => id !== tabId)
      serial(s, save).catch(() => {})
    }
  }
})

// 主页面换掉了：旧页面连同没保存的内容都已不在，之后照常关。页内跳转不触发这个事件
chrome.debugger?.onEvent.addListener((source, method, params) => {
  if (method !== 'Page.frameNavigated' || source?.tabId == null || source.sessionId || !params?.frame || params.frame.parentId != null) return
  load().then(() => dropAsked(source.tabId)).catch(() => {})
})

// service worker 每次启动扫一遍孤儿组（扩展重新加载、浏览器重启、host 异常退出后遗留的组）
sweepOrphans().catch(() => {})
