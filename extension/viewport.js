// 视口模拟：让单个标签按指定宽高排版（innerWidth / matchMedia / media query 都按它算），不改真实窗口。
// 期望值记在 wanted 里；调试器空闲断开后 Chrome 会丢掉模拟，下一次工具调用由 withViewport 重新挂上并恢复。
// 行为见 specs/viewport.md。
import { attach, detachIfFree, isAttached, onDebuggerAttached, send, withDebugger } from './debugger.js'
import { wakeHidden } from './background-tab.js'
import { sessionClosedHooks } from './sessions.js'
import { api } from './limits.js'

const SETTLE_MS = 3000 // 等页面按新尺寸重排的上限
const POLL_MS = 100
const MEASURE_MS = 1500 // 单次读页面尺寸的上限
const TOUCH_POINTS = 5

const wanted = new Map() // tabId -> { width, height, zoom, applying, dirty }

const fail = (code, message) => Object.assign(new Error(message), { code })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 页面缩放为 z 时，CSS 宽度 = 模拟宽度 / z，所以先乘回来；向上取整保证换算后不小于要求的宽度
async function apply(tabId, st) {
  const zoom = await api.tabs.getZoom(tabId).catch((e) => {
    if (e?.code === 'browser_timeout') throw e // 不知道缩放就不能当成 100%：发出去的尺寸会是错的
    return 1
  })
  st.zoom = zoom || 1
  await Promise.all([
    send(tabId, 'Emulation.setDeviceMetricsOverride', {
      width: Math.ceil(st.width * st.zoom),
      height: Math.ceil(st.height * st.zoom),
      deviceScaleFactor: 0, // 沿用真实屏幕的像素比
      mobile: false, // true 会引入页面级缩放，截图坐标与点击坐标就对不上了
    }),
    send(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: TOUCH_POINTS }),
  ])
}

function start(tabId, st) {
  st.dirty = true
  st.applying = apply(tabId, st)
  st.applying.catch(() => {}) // 真正的处理在 ready() 里 await
}

// 读不到（页面卡住、弹着对话框）返回 null
async function measure(tabId) {
  const expression = `({ innerWidth, innerHeight, narrow: matchMedia('(max-width: 768px)').matches, coarse: matchMedia('(pointer: coarse)').matches, viewportMeta: !!document.querySelector('meta[name="viewport"]'), blank: location.href === 'about:blank' })`
  const r = await send(tabId, 'Runtime.evaluate', { expression, returnByValue: true }, MEASURE_MS).catch(() => null)
  return r?.result?.value ?? null
}

const matches = (m, st) => m !== null && Math.abs(m.innerWidth - st.width) <= Math.max(1, 1 / st.zoom)

// 等到页面真的按要求的宽度排版；返回最后一次读到的值
async function settle(tabId, st) {
  const until = Date.now() + SETTLE_MS
  let m = await measure(tabId)
  if (!matches(m, st)) await wakeHidden(tabId) // 隐藏标签不渲染就不会重排
  while (!matches(m, st) && Date.now() < until) {
    await sleep(POLL_MS)
    m = await measure(tabId)
  }
  return m
}

// 前置：在 withDebugger 内。保证已挂载、命令已发出、页面已重排；返回实测值（没有重排过则为 undefined）
async function ready(tabId, st) {
  await attach(tabId) // 已挂载时立即返回；重新挂载会触发下面的 onDebuggerAttached
  if (!st.applying) start(tabId, st)
  await st.applying
  if (!st.dirty) return undefined
  const m = await settle(tabId, st)
  if (m !== null && !matches(m, st)) {
    throw fail('viewport_not_applied', `The page is ${m.innerWidth}x${m.innerHeight}, not the requested ${st.width}x${st.height}`)
  }
  st.dirty = m === null // 没读到就留着，下一次调用再确认
  return m
}

/** 开启（或改成新尺寸）。成功返回实测值；没有生效则撤销并 reject。确认期间 signal 中止（弹窗、Stop）：保留模拟，由下一次 withViewport 确认 */
export async function emulateViewport(tabId, width, height, signal) {
  const st = { width, height, zoom: 1, applying: null, dirty: true }
  wanted.set(tabId, st)
  try {
    const m = await withDebugger(tabId, () => ready(tabId, st))
    if (!m) throw fail('viewport_not_applied', 'The page did not answer, so its viewport size could not be confirmed. A dialog may be open or the page may be frozen')
    return m
  } catch (e) {
    if (!signal?.aborted && wanted.get(tabId) === st) await clearViewport(tabId)
    throw e
  }
}

/** 关闭模拟，并在没有别的用途时立即断开调试器（横幅随之消失）。返回之前是否开着 */
export async function clearViewport(tabId) {
  if (!wanted.delete(tabId)) return false
  if (isAttached(tabId)) {
    await Promise.all([
      send(tabId, 'Emulation.clearDeviceMetricsOverride').catch(() => {}),
      send(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {}),
    ])
    await detachIfFree(tabId)
  }
  return true
}

/** 在模拟状态下执行一次工具调用；标签没开模拟时直接执行。恢复不了就撤销模拟并报错，不让调用悄悄落到桌面版 */
export async function withViewport(tabId, fn) {
  const st = wanted.get(tabId)
  if (!st) return fn()
  return withDebugger(tabId, async () => {
    try {
      await ready(tabId, st)
    } catch (e) {
      if (wanted.get(tabId) === st) await clearViewport(tabId)
      throw fail('viewport_lost', `Mobile emulation (${st.width}x${st.height}) could not be restored and is now off, so nothing was run: ${e?.message ?? e}. Call resize_window again to turn it back on.`)
    }
    return fn()
  })
}

// ---------- 导入时副作用 ----------
onDebuggerAttached((tabId) => {
  const st = wanted.get(tabId)
  if (st) start(tabId, st)
})
// 换到缩放比例不同的网站（或用户调了缩放）：换算系数变了，重发一次
chrome.tabs.onZoomChange.addListener(({ tabId, newZoomFactor }) => {
  const st = wanted.get(tabId)
  if (st && isAttached(tabId) && newZoomFactor !== st.zoom) start(tabId, st)
})
chrome.tabs.onRemoved.addListener((tabId) => wanted.delete(tabId))
sessionClosedHooks.push((tabIds) => {
  for (const id of tabIds) wanted.delete(id)
})
