// iframe 支持：每个 frame 各扫一次，编号带 frame 前缀（主 frame 不带，如 `f2:ref_5`）；
// 按编号点击时在对应 frame 里算位置，再加上各层 iframe 在父页面里的偏移，换成主页面坐标。
// 偏移换算是新写的：跨源 iframe 拿不到 frameElement，改用「子 frame postMessage 给父 frame，父按 event.source 对上 iframe 元素」。

import { INJECT_TIMEOUT_MS, pageLoadingError } from './errors.js'
import { inject } from './inject.js'
import { api } from './limits.js'

const PREFIX = /^f(\d+):(ref_\d+)$/

// 06 form_input 等直接用：'f2:ref_5' -> { frameId: 2, ref: 'ref_5' }；'ref_5' -> { frameId: 0, ref: 'ref_5' }
export function parseRef(ref) {
  const m = PREFIX.exec(ref)
  return m ? { frameId: Number(m[1]), ref: m[2] } : { frameId: 0, ref }
}

// 迟到的脚本（扩展已放弃等待）什么都不做：不能过了很久才去填表、传文件
const call = (o, a, until) => (Date.now() > until ? null : (window.__jevScan?.[o](...a) ?? null))

// 在指定 frame 里调页内函数；没注入（刷新过或第一次读）才注入 page-scan.js，之后复用
export async function inPage(tabId, op, args, frameId = 0, ms = INJECT_TIMEOUT_MS) {
  const target = { tabId, frameIds: [frameId] }
  const end = Date.now() + ms // 几次注入合起来的上限
  const left = () => Math.max(1, end - Date.now())
  const run = () =>
    inject({ target, func: call, args: (until) => [op, args, until] }, left()).catch((e) => {
      // iframe 已被移除：编号作废
      if (frameId !== 0 && /No frame with id/.test(e?.message)) throw Object.assign(new Error(`Frame ${frameId} no longer exists, so its refs are invalid. Run read_page again.`), { code: 'ref_stale' })
      throw e
    })
  let [r] = await run()
  if (r?.result == null) {
    await inject({ target, files: ['page-scan.js'] }, left())
    ;[r] = await run()
  }
  if (r?.result == null) throw Object.assign(new Error('The page script returned no result'), { code: 'injected_script_failed' })
  return r.result
}

// 带 frame 前缀的编号 → 在对应 frame 里调页内函数，第一个参数换成 frame 内的本地编号
// 例：callOnRef(tabId, 'f2:ref_5', 'formInput', [value])  →  在 frame 2 里执行 window.__jevScan.formInput('ref_5', value)
export function callOnRef(tabId, ref, op, args = [], ms) {
  const p = parseRef(ref)
  return inPage(tabId, op, [p.ref, ...args], p.frameId, ms)
}

const ALL_FRAMES_MS = 8000

// 所有 frame 各扫一次，返回 [{frameId, result}]，主 frame 在最前；没注入的 frame 补注入后重试。
// 只要有一个 iframe 一直加载不完，Chrome 就不返回整批结果：等不到、或里面没有主 frame 的结果，就只扫主 frame，结果带 partial: true
export async function scanAll(tabId, args, op = 'scan') {
  try {
    return await scanFrames(tabId, args, op)
  } catch (e) {
    if (e?.code !== 'page_loading') throw e
    return [{ frameId: 0, result: await inPage(tabId, op, args), partial: true }]
  }
}

async function scanFrames(tabId, args, op) {
  const end = Date.now() + ALL_FRAMES_MS
  const left = () => Math.max(1, end - Date.now())
  const run = (target) => inject({ target, func: call, args: (until) => [op, args, until] }, left())
  const results = await run({ tabId, allFrames: true })
  const missing = results.filter((r) => r.result == null).map((r) => r.frameId)
  if (missing.length) {
    await inject({ target: { tabId, frameIds: missing }, files: ['page-scan.js'] }, left())
    const again = await run({ tabId, frameIds: missing })
    for (const a of again) results[results.findIndex((r) => r.frameId === a.frameId)] = a
  }
  const out = results.filter((r) => r.result != null).sort((a, b) => a.frameId - b.frameId)
  if (out[0]?.frameId !== 0) throw pageLoadingError(ALL_FRAMES_MS) // 主页面没给结果（正在跳转、脚本迟到作废）：由 scanAll 单独再问一次
  return out
}

// 把一个 frame 的扫描结果里的编号加上前缀
export function prefixRefs(text, frameId) {
  return frameId === 0 ? text : text.replace(/\[(ref_\d+)\]/g, `[f${frameId}:$1]`)
}

// ---- iframe 偏移 ----
// 以下三个函数在页面里跑（经 executeScript 序列化），不能引用外部变量。
// 父 frame：监听子 frame 的探测消息，按 event.source 找到 iframe 元素，记下内容区左上角（父视口坐标）
function installProbe() {
  if (window.__jevProbe) return
  const P = (window.__jevProbe = { done: new Map(), waiters: new Map() })
  window.addEventListener('message', (e) => {
    const token = e.data && e.data.__jevProbe
    if (!token) return
    let off = null
    for (const f of document.querySelectorAll('iframe,frame')) {
      if (f.contentWindow !== e.source) continue
      const r = f.getBoundingClientRect()
      const cs = getComputedStyle(f)
      off = [r.left + f.clientLeft + parseFloat(cs.paddingLeft || 0), r.top + f.clientTop + parseFloat(cs.paddingTop || 0)]
      break
    }
    P.done.set(token, off)
    P.waiters.get(token)?.(off)
  })
}
function awaitProbe(token, ms) {
  const P = window.__jevProbe
  if (P.done.has(token)) return P.done.get(token)
  return new Promise((res) => {
    P.waiters.set(token, res)
    setTimeout(() => res(null), ms)
  })
}
function postProbe(token) {
  parent.postMessage({ __jevProbe: token }, '*')
  return true
}

const PROBE_MS = 5000

// frame 内视口坐标 → 主页面视口坐标：逐层加上 iframe 内容区在父 frame 里的偏移
export async function toMainCoords(tabId, frameId, [x, y]) {
  if (frameId === 0) return [x, y]
  const frames = await api.webNavigation.getAllFrames({ tabId })
  const parentOf = new Map(frames.map((f) => [f.frameId, f.parentFrameId]))
  while (frameId !== 0) {
    const parentId = parentOf.get(frameId)
    if (parentId === undefined || parentId < 0) throw Object.assign(new Error(`Frame ${frameId} no longer exists`), { code: 'ref_stale' })
    const token = crypto.randomUUID()
    await inject({ target: { tabId, frameIds: [parentId] }, func: installProbe }, PROBE_MS)
    await inject({ target: { tabId, frameIds: [frameId] }, func: postProbe, args: [token] }, PROBE_MS)
    const [r] = await inject({ target: { tabId, frameIds: [parentId] }, func: awaitProbe, args: [token, 3000] }, PROBE_MS)
    const off = r?.result
    if (!off) throw Object.assign(new Error(`Cannot find the iframe element for frame ${frameId}`), { code: 'computer_element_not_found' })
    x += off[0]
    y += off[1]
    frameId = parentId
  }
  return [x, y]
}

// 按编号取元素在主页面里的中心点（在所属 frame 里滚到正中，再换算坐标）；form_input 等需要点击坐标时可直接用
// 元素没有可见区域时：要点击 / 悬停 / 投放的调用报错（否则会点到页面左上角）；只滚动的调用传 scrollOnly
export async function locateRef(tabId, ref, { scrollOnly = false } = {}) {
  const { frameId, ref: local } = parseRef(ref)
  const r = await inPage(tabId, 'locate', [local], frameId)
  if (!r.success) throw Object.assign(new Error(r.error), { code: r.errorCode === 'ref_stale' ? 'ref_stale' : 'computer_element_not_found' })
  if (r.invisible && !scrollOnly) {
    throw Object.assign(new Error(`${ref} has no visible area on the page, so it cannot be clicked, hovered or used as a drop target. Nothing was done.`), { code: 'element_not_visible' })
  }
  return toMainCoords(tabId, frameId, r.coordinates)
}
