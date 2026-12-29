// 时限。浏览器接口可能永远不回话（标签被冻结、窗口是空壳、浏览器自己卡住），所以每次等待都要有上限。
// 三层，里层比外层短：单次接口（limited / api）< 整次调用（callLimitMs，dispatch 执行）< server 等插件（再加 SERVER_GRACE_MS）。
// server 也导入本文件：导入时不碰 chrome。行为见 specs/limits.md。
import { withTimeout } from './errors.js'

export const API_LIMIT_MS = 10000 // 机器满载（负载 100）时，查一次标签实测会超过 5 秒
export const SERVER_GRACE_MS = 5000

const CALL_MS = 45000
const TABS_MS = 30000 // 只动标签和分组、不碰页面的方法：要装得下连着两次没回话的接口
const LONG_CALL_MS = 50000 // javascript_tool 自己的脚本上限是 40 + 5 秒；navigate 自己最多等 32 秒加载，挂调试器还可能要 10 秒
const GIF_EXPORT_MS = 170000 // 合成 120 秒 + 下载 30 秒，再留余量
const PER_KEY_MS = 30
const MAX_TYPING_MS = 600000

const UNLIMITED = new Set(['jev_task_guard', 'connect_request']) // 前者等到任务结束，后者等用户点按钮
const TABS_ONLY = new Set(['hello', 'connect_cancel', 'tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'tabs_close_group', 'batch_begin', 'batch_end', 'upload_stash', 'jev_task_release', 'session_closed'])

const positive = (n) => (typeof n === 'number' && n > 0 ? n : 0)

function extraMs(p) {
  const text = typeof p?.text === 'string' ? p.text : ''
  if (p?.action === 'wait') return Math.min(positive(p.duration), 60) * 1000
  if (p?.action === 'type') return Math.min(text.length * PER_KEY_MS, MAX_TYPING_MS)
  if (p?.action === 'key') return Math.min(text.split(/\s+/).length * (positive(p.repeat) || 1) * PER_KEY_MS, MAX_TYPING_MS)
  return 0
}

/** 一次调用最多做多久（毫秒）；本来就要等的动作把它自己的时长加进去。Infinity = 不限 */
export function callLimitMs(method, params) {
  if (UNLIMITED.has(method)) return Infinity
  if (TABS_ONLY.has(method)) return TABS_MS
  if (method === 'javascript_tool' || method === 'webmcp_call' || method === 'navigate') return LONG_CALL_MS
  if (method === 'gif_creator' && params?.action === 'export') return GIF_EXPORT_MS
  return CALL_MS + (method === 'computer' ? extraMs(params) : 0)
}

/** 等一次浏览器接口。label 写进报错，让人看得出卡在哪个接口 */
export function limited(label, run, ms = API_LIMIT_MS) {
  let job
  try {
    job = Promise.resolve(run())
  } catch (e) {
    return Promise.reject(e)
  }
  return withTimeout(job, ms, () => Object.assign(new Error(`${label} got no answer from the browser within ${ms} ms`), { code: 'browser_timeout' }))
}

/** 和 chrome.* 同名同参，但每次调用都有 API_LIMIT_MS 的上限：api.tabs.get(id) */
export const api = new Proxy({}, {
  get: (_t, ns) => new Proxy({}, {
    get: (_n, name) => (...args) => limited(`chrome.${ns}.${name}`, () => chrome[ns][name](...args)),
  }),
})

/**
 * 读标签：不存在返回 null；浏览器没回话照样抛错。两者必须分开 —— 把「没回话」当成「标签已关」，
 * 会话就会丢掉自己的标签，换站检查也会不查就放行。
 */
export const getTab = (id) =>
  api.tabs.get(id).catch((e) => {
    if (e?.code === 'browser_timeout') throw e
    return null
  })

/** 开标签。放弃等待之后浏览器才开出来的，立刻关掉：没有会话认领，只会留在用户的标签栏里 */
export function createTab(props) {
  const job = Promise.resolve(chrome.tabs.create(props))
  return limited('chrome.tabs.create', () => job).catch((e) => {
    if (e?.code === 'browser_timeout') job.then((t) => chrome.tabs.remove(t.id)).catch(() => {})
    throw e
  })
}

/** 开窗口。同 createTab：迟到开出来的立刻关掉 */
export function createWindow(props) {
  const job = Promise.resolve(chrome.windows.create(props))
  return limited('chrome.windows.create', () => job).catch((e) => {
    if (e?.code === 'browser_timeout') job.then((w) => chrome.windows.remove(w.id)).catch(() => {})
    throw e
  })
}

// ---------- 一次调用走到哪了 ----------
const INPUT_NOTE = {
  none: 'No input was sent, and none will be sent later.',
  sending: 'Part of the input was already sent. Read the page before you repeat it.',
  sent: 'The input was already sent. Read the page before you repeat it.',
}

/** 记下一次调用做完了哪几步、正在哪一步，超时时写进报错。input 只有会发鼠标 / 键盘输入的动作才设 */
export function makeTrail() {
  const done = []
  let doing = ''
  return {
    over: false, // 整次调用已超时：之后不得再开始新的动作
    input: undefined,
    abort: () => {},
    at(label) {
      if (doing) done.push(doing)
      doing = label
    },
    text() {
      const parts = []
      if (done.length) parts.push(`Finished: ${done.join(', ')}.`)
      if (doing) parts.push(`Stuck at: ${doing}.`)
      if (this.input) parts.push(INPUT_NOTE[this.input])
      return parts.join(' ')
    },
  }
}
