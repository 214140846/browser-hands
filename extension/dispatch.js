// 方法分发中枢：把 MCP 发来的 (method, params, sessionId) 路由到各工具实现，
// 并统一处理会话登记、标签准入、操作指示器、Stop 中止与「换站」守卫。
import { redactUrl, redactTitle } from './redact.js'
import { beginCall, endCall, admit, resolveTabId, listTabs, joinGroup, closeSession, closeGroup, closeOwnTab, knownOpen, reopen, tellOpen, setTask } from './sessions.js'
import { startGuard } from './guard.js'
import { CURSOR_WAIT_MS, pointIndicator, trackCall, withIndicatorHidden } from './indicator.js'
import { api, callLimitMs, createTab, limited, makeTrail } from './limits.js'
import { checkAbort, abortableSleep, stoppedError } from './abort.js'
import { setDeadline, timeLeft } from './inject.js'
import { navigate as navigateTab } from './navigate.js'
import { observe } from './observe.js'
import { recordAction, gifCreator } from './gif-recorder.js'
import { click, hover, type as typeText, key as pressKey, wheel, drag, modifierMask, isZoomChord } from './input.js'
import {
  withAwake,
  withBackground,
  wakeHidden,
  beginClickInterception,
  abortClickInterception,
  finishClickInterception,
  newTabNote,
} from './background-tab.js'
import { parseRef, prefixRefs, scanAll, inPage, callOnRef, locateRef } from './frames.js'
import { toViewport, screenshot, zoom, cacheImage, beginBatch, endAllBatches, endBatch } from './screenshot.js'
import { readConsole, readNetwork } from './logs.js'
import { findAi } from './find-ai.js'
import { javascriptTool, fileUpload, uploadImage, resizeWindow, uploadStash } from './page-tools.js'
import { withViewport } from './viewport.js'
import { answerDialog, openDialogText, stopOnDialog } from './dialogs.js'
import { webmcpList, webmcpCall, peekTools, formatHint } from './webmcp.js'

export const PROTOCOL_VERSION = 1

// ---------- 常量 ----------
const DEFAULT_MAX_CHARS = 50000
const NAME_LIMIT = 60
const WHEEL_STEP_PX = 100
const WHEEL_FALLBACK_MS = 6000
const WAIT_MAX_SECONDS = 10
const REPEAT_MAX = 100
const HINT_MS = 2500 // 附带的 WebMCP 提示最多等这么久

// 刷新快捷键 -> 是否绕过缓存
const REFRESH_KEYS = new Map([
  ['cmd+r', false],
  ['ctrl+r', false],
  ['f5', false],
  ['cmd+shift+r', true],
  ['ctrl+f5', true],
  ['shift+f5', true],
])

// ---------- 小工具 ----------
const fail = (code, message) => Object.assign(new Error(message), { code })
const invalid = (message) => fail('invalid_params', message)
const isPair = (v) => Array.isArray(v) && v.length === 2
const round = (n) => Math.round(n)

// ---------- 模块级状态 ----------
const tasks = new Map() // taskId -> { sessionId, release }
const stoppedSessions = new Set()
const connects = new Map() // requestId -> { finish, windowId, settled }

// ---------- 握手 ----------
export async function profileEmail() {
  try {
    const info = await api.identity.getProfileUserInfo({ accountStatus: 'ANY' })
    return typeof info?.email === 'string' ? info.email : ''
  } catch {
    return ''
  }
}

// 这个浏览器的编号，没有就生成。几个会话会同时来握手：共用同一次读写，否则每个会话各拿到一个编号，存下来的只有最后一个
let idJob
const profileIdOnce = () =>
  (idJob ??= (async () => {
    const { profileId } = await limited('chrome.storage.local.get', () => chrome.storage.local.get('profileId'))
    if (typeof profileId === 'string' && profileId) return profileId
    const fresh = crypto.randomUUID()
    await limited('chrome.storage.local.set', () => chrome.storage.local.set({ profileId: fresh }))
    return fresh
  })().finally(() => (idJob = undefined)))

async function hello() {
  const profileId = await profileIdOnce()
  const stored = await limited('chrome.storage.local.get', () => chrome.storage.local.get('profileName'))
  const platform = await api.runtime.getPlatformInfo()
  return {
    profileId,
    platform: platform.os,
    profileName: stored.profileName ?? '',
    email: await profileEmail(),
    extensionVersion: chrome.runtime.getManifest().version,
    protocolVersion: PROTOCOL_VERSION,
  }
}

// ---------- 连接确认窗口 ----------
const closeWindow = (id) => {
  try {
    Promise.resolve(chrome.windows.remove(id)).catch(() => {})
  } catch {}
}

function settleConnect(requestId, result, closeIt) {
  const c = connects.get(requestId)
  if (!c) return false
  connects.delete(requestId)
  c.settled = true
  c.finish(result)
  if (closeIt && c.windowId !== undefined) closeWindow(c.windowId)
  return true
}

function connectRequest({ requestId }) {
  return new Promise((finish) => {
    const c = { finish, windowId: undefined, settled: false }
    connects.set(requestId, c)
    Promise.resolve(
      chrome.windows.create({
        url: chrome.runtime.getURL(`connect.html?rid=${encodeURIComponent(requestId)}`),
        type: 'popup',
        focused: true,
        width: 440,
        height: 320,
      }),
    ).then(
      (w) => {
        c.windowId = w?.id
        if (c.settled && c.windowId !== undefined) closeWindow(c.windowId) // 取消先于开窗
      },
      () => {},
    )
  })
}

function connectCancel({ requestId }) {
  settleConnect(requestId, { connected: false, reason: 'cancelled' }, true)
  return {}
}

chrome.windows.onRemoved.addListener((windowId) => {
  for (const [rid, c] of [...connects]) {
    if (c.windowId === windowId) settleConnect(rid, { connected: false, reason: 'closed' }, false)
  }
})

const cleanName = (raw) => (typeof raw === 'string' ? raw.slice(0, NAME_LIMIT) : '')

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender?.id !== chrome.runtime.id) return undefined
  if (msg === null || typeof msg !== 'object') return undefined
  if (msg.type === 'connectDecision') {
    const name = cleanName(msg.name)
    ;(async () => {
      try {
        if (name) await chrome.storage.local.set({ profileName: name })
        settleConnect(msg.requestId, { connected: true, profileName: name }, true)
        reply({ ok: true })
      } catch {
        reply({ ok: false })
      }
    })()
    return true
  }
  if (msg.type === 'setProfileName') {
    const name = cleanName(msg.name)
    chrome.storage.local.set({ profileName: name }).then(
      () => reply({ ok: true }),
      () => reply({ ok: false }),
    )
    return true
  }
  return undefined
})

// ---------- 任务守卫 ----------
function taskGuard({ taskId }, _s, _g, signal, sessionId) {
  return new Promise((resolve) => {
    tasks.set(taskId, { sessionId, release: () => resolve({ released: true }) })
    // 先于 handle 的 reject 同步打上 Stop 标记
    signal?.addEventListener('abort', () => stoppedSessions.add(sessionId), { once: true })
  })
}

function taskRelease({ taskId }, _s, _g, _signal, sessionId) {
  const t = tasks.get(taskId)
  if (t) {
    tasks.delete(taskId)
    stoppedSessions.delete(t.sessionId)
    t.release()
  }
  stoppedSessions.delete(sessionId)
  return {}
}

function dropSessionState(sessionId) {
  for (const [id, t] of [...tasks]) {
    if (t.sessionId === sessionId) {
      tasks.delete(id)
      t.release()
    }
  }
  stoppedSessions.delete(sessionId)
}

// ---------- read_page / get_page_text / form_input ----------
const pageError = (res, code) => Object.assign(new Error(res.error), { code })

const redactLinks = (text) =>
  text.replace(/(\bhref=)(["'])(.*?)\2/g, (_m, pre, q, v) => `${pre}${q}${redactUrl(v)}${q}`)

const prefixCompact = (text, frameId) => (frameId ? text.replace(/^ref_/gm, `f${frameId}:ref_`) : text)

async function maybeWebMcpHint(tabId) {
  try {
    return formatHint(await limited('the WebMCP probe', () => peekTools(tabId), HINT_MS))
  } catch {
    return ''
  }
}

async function readPage(params, s, g) {
  const tabId = resolveTabId(params, s)
  await g.check('read_page')
  const opts = {
    filter: params.filter || 'interactive',
    depth: params.depth ?? null,
    maxChars: params.max_chars ?? DEFAULT_MAX_CHARS,
    refId: null,
    compact: Boolean(params.compact),
  }

  if (params.ref_id) {
    const { frameId, ref } = parseRef(params.ref_id)
    const res = await inPage(tabId, 'scan', [{ ...opts, refId: ref }], frameId)
    if (res.error) throw pageError(res, res.errorCode)
    const out = { ...res, tabId }
    if (typeof res.pageContent === 'string') out.pageContent = redactLinks(prefixRefs(res.pageContent, frameId))
    if (typeof res.compact === 'string') out.compact = prefixCompact(res.compact, frameId)
    const hint = await maybeWebMcpHint(tabId)
    if (hint) out.webmcpHint = hint
    return out
  }

  const frames = await scanAll(tabId, [opts])
  const main = frames.find((f) => f.frameId === 0) ?? frames[0]
  if (main.result.error) throw pageError(main.result, main.result.errorCode)
  const pieces = main.result.pageContent ? [main.result.pageContent] : []
  const lists = main.result.compact ? [main.result.compact] : []
  for (const { frameId, result } of frames) {
    if (frameId === main.frameId || result.error || !result.pageContent) continue
    pieces.push(`--- iframe f${frameId} ---`, prefixRefs(result.pageContent, frameId))
    if (result.compact) lists.push(prefixCompact(result.compact, frameId))
  }
  if (main.partial) pieces.push('--- iframes not listed: at least one of them did not answer in time ---')
  const out = { ...main.result, pageContent: redactLinks(pieces.join('\n')), tabId }
  const offscreen = frames.reduce((n, f) => n + (f.result.offscreen ?? 0), 0)
  if (offscreen) out.offscreen = offscreen
  if (lists.length) out.compact = lists.join('\n')
  else if (main.result.compact === undefined) delete out.compact
  const hint = await maybeWebMcpHint(tabId)
  if (hint) out.webmcpHint = hint
  return out
}

async function getPageText(params, s, g) {
  const tabId = resolveTabId(params, s)
  await g.check('get_page_text')
  const res = await inPage(tabId, 'pageText', [params.max_chars ?? DEFAULT_MAX_CHARS])
  if (res.error) throw pageError(res, 'get_page_text_no_content')
  return { ...res, tabId, title: redactTitle(res.title, res.url), url: redactUrl(res.url) }
}

async function formInput(params, s, g, signal) {
  const tabId = resolveTabId(params, s)
  const { ref, value } = params
  if (!ref || value === undefined || value === null) throw invalid('form_input needs a non-empty "ref" and a "value"')
  await g.check('form_input')
  checkAbort(signal)
  const res = await callOnRef(tabId, ref, 'formInput', [value], timeLeft(signal))
  if (res.error) throw pageError(res, res.errorCode)
  return { tabId, output: res.output }
}

// ---------- computer ----------
const wrapStepError = (e) => {
  const err = new Error(`computer action failed: ${e?.message ?? e}`)
  err.code = e?.code ?? 'computer_action_failed'
  err.cause = e
  return err
}
// 执行步骤：后台模式里的整段操作，失败统一包装
const step = (tabId, fn) => withBackground(tabId, fn).catch((e) => Promise.reject(wrapStepError(e)))

// 点击 / 悬停的目标点：ref 优先，否则截图坐标
const pointNeeded = (p) => {
  if (!p.ref && !isPair(p.coordinate)) throw invalid('Provide "ref" or a two-element "coordinate"')
}
const resolvePoint = (c, label) => (c.params.ref ? locateRef(c.tabId, c.params.ref) : toViewport(c.tabId, c.params.coordinate, label))
const describePoint = (p) => (p.ref ? p.ref : `${round(p.coordinate[0])},${round(p.coordinate[1])}`)

const clicker = (label, button, count, intercept) => async (c) => {
  pointNeeded(c.params)
  c.trail.input = 'none'
  await c.recheck(label)
  c.trail.at('find the target')
  const [x, y] = await resolvePoint(c, label)
  const mask = c.params.modifiers ? modifierMask(c.params.modifiers) : 0
  c.trail.at('move the cursor')
  await pointIndicator(c.tabId, x, y, CURSOR_WAIT_MS) // 等光标走到再点（≤250ms），轨迹才看得见
  c.trail.at('prepare the page for the click')
  const token = intercept ? await beginClickInterception(c.tabId) : null
  const before = async () => {
    await c.g.check(`${label} (before press)`)
    checkAbort(c.signal) // 放在最后：查网站期间调用可能已超时，之后不能再按下
    c.trail.input = 'sending'
    c.trail.at('press the mouse button')
  }
  try {
    await withIndicatorHidden(c.tabId, () => step(c.tabId, () => click(c.tabId, x, y, button, count, mask, before, c.signal)), [Math.round(x), Math.round(y)])
  } catch (e) {
    if (intercept) await abortClickInterception(token)
    throw e
  }
  c.trail.input = 'sent'
  c.trail.at('look for new tabs')
  const note = intercept ? newTabNote(await finishClickInterception(token, c.s)) : ''
  return { output: `${label} @ ${describePoint(c.params)}${note}` }
}

const keyAction = async (c) => {
  const { text, repeat: rawRepeat } = c.params
  if (typeof text !== 'string' || !text) throw invalid('"text" must be a non-empty string')
  const repeat = rawRepeat ?? 1
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > REPEAT_MAX) throw invalid(`"repeat" must be an integer from 1 to ${REPEAT_MAX}`)
  const keys = text.split(/\s+/).filter(Boolean)
  if (!keys.length) throw invalid('"text" has no keys')
  const refresh = keys.length === 1 ? REFRESH_KEYS.get(keys[0].toLowerCase()) : undefined
  if (refresh !== undefined) {
    await c.recheck('key')
    checkAbort(c.signal)
    await api.tabs.reload(c.tabId, { bypassCache: refresh })
    return { output: `reload | ${keys[0]}` }
  }
  const zoomKey = keys.find((k) => isZoomChord(k))
  if (zoomKey !== undefined) throw invalid(`Page zoom shortcut is not allowed: ${zoomKey}`)
  c.trail.input = 'none'
  await c.recheck('key')
  c.trail.at('press the keys')
  await step(c.tabId, async () => {
    for (let i = 0; i < repeat; i++) {
      for (const k of keys) {
        checkAbort(c.signal)
        c.trail.input = 'sending'
        await pressKey(c.tabId, k, c.signal)
      }
    }
  })
  return { output: `key | ${text}${repeat > 1 ? ` ×${repeat}` : ''}` }
}

const DIRECTIONS = {
  up: (n) => [0, -n],
  down: (n) => [0, n],
  left: (n) => [-n, 0],
  right: (n) => [n, 0],
}

const scrollAction = async (c) => {
  const { coordinate, scroll_direction: dir = 'down' } = c.params
  if (!isPair(coordinate)) throw invalid('"coordinate" must be a two-element array')
  if (!Object.hasOwn(DIRECTIONS, dir)) throw invalid(`Unknown scroll_direction: ${dir}`)
  const amount = c.params.scroll_amount || 3
  await c.recheck('scroll')
  const [x, y] = toViewport(c.tabId, coordinate, 'scroll')
  const [dx, dy] = DIRECTIONS[dir](amount * WHEEL_STEP_PX)
  c.trail.input = 'none'
  await pointIndicator(c.tabId, x, y, CURSOR_WAIT_MS)
  await step(c.tabId, async () => {
    checkAbort(c.signal)
    c.trail.input = 'sending'
    c.trail.at('scroll')
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('wheel did not respond')), WHEEL_FALLBACK_MS)
    })
    try {
      await Promise.race([Promise.resolve().then(() => wheel(c.tabId, x, y, dx, dy, c.signal)), timeout])
    } catch {
      checkAbort(c.signal) // 被 Stop 或弹窗打断的滚动不补滚
      await inPage(c.tabId, 'scrollFallback', [x, y, dx, dy], 0, timeLeft(c.signal))
    } finally {
      clearTimeout(timer)
    }
  })
  return { output: `scroll ${dir}×${amount} @ ${round(coordinate[0])},${round(coordinate[1])}` }
}

const shotAction = (isZoom) => async (c) => {
  await c.recheck(isZoom ? 'zoom' : 'screenshot')
  const { scale, region } = c.params
  return step(c.tabId, async () => {
    c.trail.at('wake the page')
    await wakeHidden(c.tabId)
    c.trail.at('capture the image')
    const shot = isZoom ? await zoom(c.tabId, region, scale, c.g) : await screenshot(c.tabId, scale, c.g, c.s?.id)
    const imageId = cacheImage(c.s?.id ?? c.s?.name ?? '', shot.base64, shot.format)
    const size = `${shot.width}x${shot.height}`
    const output = isZoom
      ? `zoom ${size} | ${imageId}`
      : `shot ${size} | viewport ${shot.frameWidth}x${shot.frameHeight} | ${imageId}`
    return { output, imageId, base64Image: shot.base64, imageFormat: shot.format }
  })
}

const ACTIONS = {
  left_click: clicker('click', 'left', 1, true),
  double_click: clicker('click×2', 'left', 2, true),
  triple_click: clicker('click×3', 'left', 3, true),
  right_click: clicker('rclick', 'right', 1, false),
  hover: async (c) => {
    pointNeeded(c.params)
    await c.recheck('hover')
    const [x, y] = await resolvePoint(c, 'hover')
    await pointIndicator(c.tabId, x, y, CURSOR_WAIT_MS)
    await step(c.tabId, () => hover(c.tabId, x, y, c.signal))
    return { output: `hover @ ${describePoint(c.params)}` }
  },
  left_click_drag: async (c) => {
    const { start_coordinate: from, coordinate: to } = c.params
    if (!isPair(from) || !isPair(to)) throw invalid('Drag needs "start_coordinate" and "coordinate", each a two-element array')
    await c.recheck('drag')
    const a = toViewport(c.tabId, from, 'drag start')
    const b = toViewport(c.tabId, to, 'drag end')
    c.trail.input = 'none'
    await pointIndicator(c.tabId, a[0], a[1])
    await step(c.tabId, () => {
      checkAbort(c.signal)
      c.trail.input = 'sending'
      c.trail.at('drag')
      return drag(c.tabId, a, b, c.signal)
    })
    return { output: `drag ${round(from[0])},${round(from[1])} => ${round(to[0])},${round(to[1])}` }
  },
  type: async (c) => {
    const { text } = c.params
    if (typeof text !== 'string' || !text) throw invalid('"text" must be a non-empty string')
    await c.recheck('type')
    c.trail.input = 'none'
    await step(c.tabId, () => {
      checkAbort(c.signal)
      c.trail.input = 'sending'
      c.trail.at('type the text')
      return typeText(c.tabId, text, c.signal)
    })
    return { output: `type | ${text}` }
  },
  key: keyAction,
  scroll: scrollAction,
  scroll_to: async (c) => {
    const { ref } = c.params
    if (!ref) throw invalid('"ref" is required for scroll_to')
    await c.recheck('scroll_to')
    await locateRef(c.tabId, ref, { scrollOnly: true })
    return { output: `scroll_to | ${ref}` }
  },
  wait: async (c) => {
    const { duration } = c.params
    if (!(duration > 0) || duration > WAIT_MAX_SECONDS) throw invalid(`"duration" must be greater than 0 and at most ${WAIT_MAX_SECONDS} seconds`)
    await abortableSleep(duration * 1000, c.signal)
    return { output: `wait ${duration}s` }
  },
  screenshot: shotAction(false),
  zoom: shotAction(true),
}

// 里层先到时限时，也说明走到了哪一步、输入发没发出去
const TIMEOUTS = new Set(['browser_timeout', 'cdp_timeout', 'page_loading'])
function explainTimeout(e, trail) {
  const where = TIMEOUTS.has(e?.code) ? trail.text() : ''
  if (where) e.message = `${String(e.message).replace(/[.\s]*$/, '')}. ${where}`
  return e
}

async function computer(params, s, g, signal, _sessionId, trail) {
  const tabId = resolveTabId(params, s)
  checkAbort(signal)
  const { action } = params
  if (typeof action !== 'string' || !Object.hasOwn(ACTIONS, action)) throw invalid(`computer: unsupported action ${action}`)
  const c = { params, s, g, signal, tabId, trail, recheck: (stage) => g.check(`computer ${stage}`) }
  let result
  try {
    result = await ACTIONS[action](c)
  } catch (e) {
    throw explainTimeout(e, trail)
  }
  trail.at('record the action')
  await recordAction(s, tabId, 'computer', params, result)
  return { tabId, ...result }
}

// ---------- 其余工具 ----------
async function tabsContext(params, s) {
  if (typeof params.session_name === 'string') await setTask(s, params.session_name)
  else if (typeof params.default_name === 'string') await setTask(s, params.default_name, false)
  const tabs = await listTabs(s)
  return {
    availableTabs: tabs.map((t) => {
      const url = t.url ?? t.pendingUrl ?? ''
      const dialog = openDialogText(t.id)
      return { tabId: t.id, title: redactTitle(t.title ?? '', url), url: redactUrl(url), ...(dialog && { dialog }) }
    }),
    tabGroupId: s.groupId,
    initialTabId: s.mainTabId,
  }
}

async function tabsCreate(_params, s) {
  // 会话的标签已全关（组已消失）：新开的标签就是新组的主标签
  if (!(await listTabs(s)).length) return { tabId: await reopen(s), title: '', url: 'about:blank' }
  const tab = await createTab({ windowId: s.windowId, active: false, url: 'about:blank' })
  await joinGroup(s, tab.id).catch((e) => {
    api.tabs.remove(tab.id).catch(() => {}) // 没进组的标签不归任何会话，会一直留在用户的标签栏里
    throw e
  })
  return { tabId: tab.id, title: '', url: 'about:blank' }
}

async function tabsClose({ tabId }, s, _g, _signal, _sessionId, trail) {
  if (!(await closeOwnTab(s, tabId, trail.knownOpen))) throw Object.assign(fail('tab_not_closed', `Tab ${tabId} did not close. The page is probably asking "Leave site?" because it has unsaved changes.`), { openTabIds: [tabId] })
  return { tabId }
}

async function navigateTool(params, s, _g, signal) {
  const tabId = resolveTabId(params, s)
  const res = await navigateTab(tabId, params, signal)
  await recordAction(s, tabId, 'navigate', params, res)
  const out = { tabId, ...res }
  const hint = await maybeWebMcpHint(tabId)
  if (hint) out.webmcpHint = hint
  return out
}

// ---------- 方法表：[类别, 实现] ----------
// tab：挂指示器到标签；guard：起守卫；page：要页面回应，弹窗开着时不能执行、执行中出现弹窗要停下；
// attach：会改动页面但自己不挂调试器，执行期间代为挂上，否则收不到弹窗事件
const T = { tab: true, guard: true, page: true }
const A = { ...T, attach: true }
const N = { tab: true, guard: false, page: true }
const P = { tab: false, guard: false, page: true }
const O = { tab: false, guard: false }
const METHODS = {
  read_page: [T, readPage],
  get_page_text: [T, getPageText],
  form_input: [A, formInput],
  computer: [T, computer],
  javascript_tool: [T, (p, s, g, signal) => javascriptTool(p, s, g, signal)],
  file_upload: [A, (p, s, g, signal) => fileUpload(p, s, g, signal)],
  upload_image: [A, (p, s, g, signal) => uploadImage(p, s, g, signal)],
  webmcp_list: [T, (p, s, g) => webmcpList(p, s, g)],
  webmcp_call: [A, (p, s, g, signal) => webmcpCall(p, s, g, signal)],
  navigate: [N, navigateTool],
  jev_task_guard: [{ tab: true, guard: false }, taskGuard], // 一直等到任务结束，弹窗不能打断它
  connect_request: [O, connectRequest],
  connect_cancel: [O, connectCancel],
  hello: [O, hello],
  tabs_context_mcp: [O, tabsContext],
  tabs_create_mcp: [O, tabsCreate],
  tabs_close_mcp: [O, tabsClose],
  answer_dialog: [O, async (p, s) => ({ tabId: resolveTabId(p, s), ...(await answerDialog(resolveTabId(p, s), p)) })],
  jev_observe: [P, (p, s, _g, signal) => observe(resolveTabId(p, s), { max: p.max }, signal)],
  jev_task_release: [O, taskRelease],
  gif_creator: [P, async (p, s, _g, signal) => ({ tabId: resolveTabId(p, s), ...(await gifCreator(p, s, resolveTabId(p, s), signal)) })],
  batch_begin: [O, (_p, s) => (beginBatch(s?.id), {})],
  batch_end: [O, (_p, s) => (endBatch(s?.id), {})],
  read_console_messages: [P, (p, s) => readConsole(p, s, undefined)],
  read_network_requests: [P, (p, s) => readNetwork(p, s, undefined)],
  resize_window: [P, (p, s, g, signal) => resizeWindow(p, signal)],
  set_viewport: [P, (p, s, g, signal) => resizeWindow(p, signal)], // 新 server 用这个名字：旧插件不认识它，会明确报错而不是假装成功
  upload_stash: [O, (p) => uploadStash(p)],
  find_ai: [O, (p) => findAi(p)],
}

// 会话标签已全关时，这些方法不补空白页（tabs_context_mcp 带 createIfEmpty: true 时除外）
const LAZY = new Set(['tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'batch_begin', 'batch_end', 'jev_task_release'])

// ---------- 入口 ----------
// 收尾用的方法：晚到也要做，不然状态收不回来
const NEVER_EXPIRES = new Set(['session_closed', 'batch_end', 'jev_task_release', 'connect_cancel'])

/** 和 host 的连接断了：没人在等结果，中止所有进行中的动作，放掉任务守卫 */
export function dropConnection() {
  abandon()
  endAllBatches() // batch_end 不会来了
  for (const [id, t] of [...tasks]) {
    tasks.delete(id)
    t.release()
  }
  stoppedSessions.clear() // 上面的中止不是用户点的 Stop，重连后同一个会话还要能用
}

const running = new Set() // 进行中的调用 { sessionId, trail }，从收到的那一刻算起，包括还在准备标签组的
// 没人在等结果了（会话结束；sessionId 缺省 = 整条连接断开）：停下还在做的，免得事后才点下去
function abandon(sessionId) {
  for (const { sessionId: sid, trail } of running) {
    if (sessionId !== undefined && sid !== sessionId) continue
    trail.over = true
    trail.abort()
  }
}

// 中止不了的：页面里已经跑起来的脚本、已经开始关的标签组
const UNSTOPPABLE = new Set(['javascript_tool', 'webmcp_call', 'tabs_close_group'])

// 每次调用都在限定时间内给出结果或错误；到时就中止动作，之后不再发任何输入。
// expiresAt：server 放弃等待的时刻。扩展卡过一阵、恢复后才收到的调用直接拒绝，不能补做
export async function handle(method, params, sessionId, expiresAt) {
  if (typeof expiresAt === 'number' && Date.now() > expiresAt && !NEVER_EXPIRES.has(method)) {
    throw fail('call_expired', `Nothing was run: ${method} reached the extension after its time limit.`)
  }
  // 收到时已经过去一段时间：做不过 server 放弃等待的时刻
  const ms = Math.min(callLimitMs(method, params), typeof expiresAt === 'number' ? Math.max(1, expiresAt - Date.now()) : Infinity)
  const trail = makeTrail()
  trail.until = Date.now() + ms
  trail.knownOpen = knownOpen() // 收到调用这一刻 agent 知道哪些没关掉：排队期间才拒绝的不算
  const entry = { sessionId, trail }
  running.add(entry)
  const job = dispatch(method, params, sessionId, trail).finally(() => running.delete(entry))
  if (!Number.isFinite(ms)) return job
  // 「没关掉」胜出、真的回给 agent 了，才算它知道；超时、被停止或连接断开时它不知道，重试不能算「知道了还要关」
  const told = (r) => r?.openTabIds && !trail.over && tellOpen(r.openTabIds)
  job.catch(() => {}) // 超时之后它才失败时，不留未处理的拒绝
  let timer
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => {
      trail.over = true
      trail.abort()
      const what = method === 'computer' && params.action ? `${method} ${params.action}` : method
      const state = UNSTOPPABLE.has(method) ? '. What it already started may still finish.' : ' and was stopped.'
      reject(fail('call_timeout', `${what} did not finish within ${ms} ms${state} ${trail.text()}`.trim()))
    }, ms)
  })
  return Promise.race([job, late])
    .then((r) => (told(r), r), (e) => { told(e); throw e })
    .finally(() => clearTimeout(timer))
}

async function dispatch(method, params, sessionId, trail) {
  if (method === 'session_closed') {
    abandon(sessionId)
    dropSessionState(sessionId)
    return closeSession(sessionId)
  }
  if (method === 'tabs_close_group' && sessionId) return closeGroup(sessionId, trail.knownOpen)
  if (!Object.hasOwn(METHODS, method)) throw fail('unknown_method', `no handler registered for "${method}"`)
  const [kind, run] = METHODS[method]
  if (!sessionId) return run(params, undefined, undefined, undefined, undefined, trail)
  if (stoppedSessions.has(sessionId) && method !== 'jev_task_release' && method !== 'batch_end') throw stoppedError()

  const newWindow = method === 'tabs_context_mcp' && params.new_window === true
  const lazy = LAZY.has(method) && !newWindow && !(method === 'tabs_context_mcp' && params.createIfEmpty === true)
  trail.at('prepare the tab group')
  const s = await beginCall(sessionId, newWindow ? { lazy, newWindow } : { lazy })
  try {
    if (trail.over) throw stoppedError() // 准备标签组期间整次调用已超时
    trail.at('check the tab')
    if (params.tabId !== undefined && method !== 'tabs_context_mcp' && method !== 'tabs_create_mcp') await admit(s, params.tabId)
    const tab = kind.tab ? resolveTabId(params, s) : undefined
    if (trail.over) throw stoppedError()
    const call = trackCall(sessionId, tab)
    trail.abort = call.abort
    setDeadline(call.signal, trail.until)
    try {
      call.stopped.catch(() => {})
      const start = async () => {
        trail.at('check the page')
        const g = kind.guard ? await startGuard(tab) : undefined
        checkAbort(call.signal)
        if (method !== 'computer') trail.at(`run ${method}`) // computer 自己逐步记
        return run(params, s, g, call.signal, sessionId, trail)
      }
      // jev_task_guard 会一直等到任务结束，不能让它占着调试器
      const show = () => (kind.tab && method !== 'jev_task_guard' ? withViewport(tab, () => (checkAbort(call.signal), start())) : start()) // 恢复模拟要等几秒，期间可能已被 Stop
      // 要页面回应的调用先保证页面醒着；navigate 不需要旧页面回应，被卸载的标签也能打开新地址
      const work = kind.page && method !== 'navigate' ? () => withAwake(resolveTabId(params, s), show) : show
      const job = kind.page ? stopOnDialog(resolveTabId(params, s), work, { abort: call.abort, attach: kind.attach }) : work()
      job.catch(() => {})
      return await Promise.race([job, call.stopped])
    } finally {
      call.done()
    }
  } finally {
    endCall(s)
  }
}
