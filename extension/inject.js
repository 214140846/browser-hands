// 往页面注入脚本的统一入口：有时限；标签被浏览器冻结时唤醒；放弃等待之后，迟到的脚本不再起作用。
// 冻结：标签在后台待久了（省电、窗口被挡住、Dia 切到别的 space），浏览器会暂停整个页面。这时注入的脚本不会执行也不会报错，
// 等用户哪天切回这个标签才一起跑完。行为见 specs/inject.md。
import { INJECT_TIMEOUT_MS, pageLoadingError, withTimeout } from './errors.js'

const WAKE_AFTER_MS = 1500 // 正常页面几十毫秒就回；这么久没回才去看是不是被冻结了

// 怎么唤醒由 background-tab.js 登记（它依赖调试器和会话，本模块不反过来依赖它们）
let wake = (_tabId, finish) => finish()
export const setWaker = (fn) => void (wake = fn)

// 整次调用的截止时刻跟着它的 signal 走。注入会改页面的脚本时，用 timeLeft 算这份脚本最多还能等多久：
// 整次调用已经报错之后，页面才醒过来的，不能再补做
const deadlines = new WeakMap()
export const setDeadline = (signal, until) => void deadlines.set(signal, until)
export const timeLeft = (signal, ms = INJECT_TIMEOUT_MS) => Math.max(1, Math.min(ms, (deadlines.get(signal) ?? Infinity) - Date.now()))

/**
 * 参数同 chrome.scripting.executeScript，另外：
 * args 可以是函数 (until) => 参数数组。until 是放弃等待的时刻（毫秒时间戳），有副作用的页内函数拿它判断自己是不是迟到了。
 * 到时仍没回：以 page_loading 失败。mayWake: false = 只等，不唤醒（唤醒会挂上调试器，页面顶部出现横幅）。
 */
export async function inject(details, ms = INJECT_TIMEOUT_MS, { mayWake = true } = {}) {
  const until = Date.now() + ms
  const { args, ...rest } = details
  const job = Promise.resolve(chrome.scripting.executeScript({ ...rest, ...(args && { args: typeof args === 'function' ? args(until) : args }) }))
  job.catch(() => {}) // 放弃等待后它才失败时，不留未处理的拒绝
  const wait = (left) => withTimeout(job, left, () => pageLoadingError(ms))
  if (!mayWake) return wait(ms)
  const late = Symbol('late')
  let timer
  const first = await Promise.race([job, new Promise((r) => (timer = setTimeout(r, Math.min(WAKE_AFTER_MS, ms), late)))]).finally(() => clearTimeout(timer))
  if (first !== late) return first
  // 不重发：唤醒后，已经排在页面里的那一份会自己跑完
  return wake(details.target.tabId, () => wait(Math.max(0, until - Date.now())))
}
