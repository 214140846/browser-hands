// 网页弹窗（alert / confirm / prompt）：记下每个标签正开着的弹窗，让进行中的调用立刻停下并带回文字，再由单独一次调用应答。
// 本模块绝不自己应答弹窗。离开页面的确认框（beforeunload）归 navigate.js，这里不碰。行为见 specs/dialogs.md。
import { onDebuggerEvent, send, withDebugger } from './debugger.js'
import { redactUrl } from './redact.js'
import { sessionClosedHooks } from './sessions.js'

const SETTLE_MS = 100 // 弹窗出现后等这么久，分清「还开着」和「浏览器当场关掉了」
const FOLLOW_UP_MS = 300 // 应答后等这么久，看页面有没有接着弹下一个
const ANSWER_LIMIT_MS = 10000
const TEXT_LIMIT = 2000

const fail = (code, message) => Object.assign(new Error(message), { code })
const invalid = (message) => fail('invalid_params', message)

// 弹窗：{ id, type, message, defaultPrompt, url, answering, result, whenClosed, close(result) }
const current = new Map() // tabId → 正开着的弹窗
const previous = new Map() // tabId → 最近关掉的弹窗，只用来解释「为什么答不了」
const watchers = new Map() // tabId → Set<(弹窗) => void>

// ---------- 记账 ----------
function opened(tabId, params) {
  close(tabId, 'unknown') // 同一标签同时只会有一个；漏收关闭事件时以新的为准
  let markClosed
  const d = {
    id: crypto.randomUUID().slice(0, 8), // 随机：代理只能从弹窗说明里拿到，不能猜
    type: params?.type ?? 'alert',
    message: String(params?.message ?? ''),
    defaultPrompt: String(params?.defaultPrompt ?? ''),
    url: params?.url ?? '',
    answering: false,
    result: '',
    whenClosed: new Promise((r) => (markClosed = r)),
  }
  d.close = (result) => {
    d.result = result
    markClosed()
  }
  current.set(tabId, d)
  // 开着期间占住调试器：空闲断开后 Chrome 会把弹窗留在屏幕上，却不再接受应答
  withDebugger(tabId, () => d.whenClosed).catch(() => {})
  for (const notify of [...(watchers.get(tabId) ?? [])]) notify(d)
}

function close(tabId, result) {
  const d = current.get(tabId)
  if (!d) return
  current.delete(tabId)
  previous.set(tabId, d)
  d.close(result)
}

function watch(tabId, notify) {
  const set = watchers.get(tabId) ?? new Set()
  watchers.set(tabId, set.add(notify))
  return () => {
    set.delete(notify)
    if (!set.size && watchers.get(tabId) === set) watchers.delete(tabId)
  }
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- 给代理看的说明 ----------
const quote = (text) =>
  text.length > TEXT_LIMIT ? `${JSON.stringify(text.slice(0, TEXT_LIMIT))} [cut: ${text.length} characters in total]` : JSON.stringify(text)

function describe(d) {
  const from = d.url ? ` from ${redactUrl(d.url)}` : ''
  const preset = d.type === 'prompt' ? ` Default answer: ${quote(d.defaultPrompt)}.` : ''
  return `Type: ${d.type}. dialogId: ${d.id}. Text written by the page${from}: ${quote(d.message)}.${preset}`
}

/** 该标签开着弹窗时返回它的说明，否则 undefined */
export function openDialogText(tabId) {
  const d = current.get(tabId)
  return d && describe(d)
}

const SENT = 'This call may have taken effect only in part. After the dialog is gone, read the page before you repeat it.'

function interruption(tabId, seen) {
  const now = current.get(tabId)
  if (now === seen) return fail('dialog_opened', `The page opened a dialog, so this call stopped at once. ${describe(seen)} ${SENT} The dialog is still waiting for an answer.`)
  const gone = `The page opened a dialog, so this call stopped at once. ${describe(seen)} It was closed without an answer from you (result: ${seen.result}). ${SENT}`
  return now ? fail('dialog_opened', `${gone} Another dialog is waiting for an answer now. ${describe(now)}`) : fail('dialog_closed', gone)
}

// ---------- 对外 ----------
/**
 * 执行一次会碰页面的调用。
 * 已有弹窗开着：不执行，直接报错。执行中出现弹窗：立即调 abort（之后不得再发输入），带着弹窗文字报错。
 * attach：自己不挂调试器的工具传 true，否则收不到弹窗事件。
 */
export async function stopOnDialog(tabId, run, { abort, attach = false }) {
  const blocking = current.get(tabId)
  if (blocking) throw fail('dialog_blocking', `Nothing was run: a dialog is open in tab ${tabId} and blocks the page. ${describe(blocking)}`)
  let seen
  let wake
  const appeared = new Promise((r) => (wake = r))
  const unwatch = watch(tabId, (d) => {
    if (seen) return
    seen = d
    abort()
    wake()
  })
  try {
    const job = (async () => (attach ? withDebugger(tabId, run) : run()))()
    job.catch(() => {}) // 被弹窗打断后它才失败时，不留未处理的拒绝
    try {
      const result = await Promise.race([job, appeared])
      if (!seen) return result
    } catch (e) {
      if (!seen) throw e
    }
    await Promise.race([seen.whenClosed, pause(SETTLE_MS)])
    throw interruption(tabId, seen)
  } finally {
    unwatch()
  }
}

/** 应答弹窗。编号必须是此刻开着的那个，所以没读过文字、或弹窗已经换了，都答不了 */
export async function answerDialog(tabId, { dialogId, accept, promptText }) {
  if (typeof dialogId !== 'string' || !dialogId) throw invalid('"dialogId" is required; it is given together with the text of the dialog')
  if (typeof accept !== 'boolean') throw invalid('"accept" must be true (OK) or false (Cancel)')
  const d = current.get(tabId)
  if (!d) {
    const was = previous.get(tabId)
    throw fail('dialog_not_open', was?.id === dialogId ? `Dialog ${dialogId} is already closed (result: ${was.result}). Nothing was answered by this call.` : 'No dialog is open in this tab, so nothing was answered.')
  }
  if (d.id !== dialogId) throw fail('dialog_changed', `Nothing was answered: ${dialogId} is not the dialog that is open now. ${describe(d)}`)
  if (d.answering) throw fail('dialog_not_open', `Dialog ${dialogId} is already being answered by another call. Nothing was answered by this call.`)
  if (promptText !== undefined && !(d.type === 'prompt' && accept)) throw invalid('"promptText" is only for accepting a prompt dialog; nothing was answered')

  d.answering = true
  const params = { accept }
  if (d.type === 'prompt' && accept) params.promptText = promptText ?? d.defaultPrompt // 不给就按默认值，与用户直接点 OK 相同
  try {
    await send(tabId, 'Page.handleJavaScriptDialog', params, ANSWER_LIMIT_MS)
  } catch (e) {
    d.answering = false
    if (!/no dialog is showing/i.test(e?.message)) throw e
    if (current.get(tabId) === d) close(tabId, 'unknown')
    throw fail('dialog_not_open', `Dialog ${dialogId} is already closed. Nothing was answered by this call.`)
  }
  if (current.get(tabId) === d) close(tabId, accept ? 'accepted' : 'dismissed')

  let next = current.get(tabId)
  if (!next) {
    let unwatch
    const another = new Promise((r) => (unwatch = watch(tabId, r)))
    await Promise.race([another, pause(FOLLOW_UP_MS)])
    unwatch()
    next = current.get(tabId)
  }
  const done = `${accept ? 'Accepted (OK)' : 'Dismissed (Cancel)'} the ${d.type} dialog ${quote(d.message)}.`
  return { output: next ? `${done} The page then opened another dialog, which is waiting for an answer. ${describe(next)}` : `${done} The page is running again; read it to see the result.` }
}

// ---------- 导入时副作用 ----------
onDebuggerEvent((tabId, method, params) => {
  if (method === 'Page.javascriptDialogOpening' && params?.type !== 'beforeunload') opened(tabId, params)
  else if (method === 'Page.javascriptDialogClosed') close(tabId, params?.result ? 'accepted' : 'dismissed')
})
// 调试器断开后就答不了了：忘掉它，别一直拦着后面的调用
chrome.debugger.onDetach.addListener((source) => {
  if (source?.tabId != null) close(source.tabId, 'unknown, the debugger was disconnected')
})
chrome.tabs.onRemoved.addListener((tabId) => {
  close(tabId, 'tab closed')
  previous.delete(tabId)
})
sessionClosedHooks.push((tabIds) => {
  for (const id of tabIds) close(id, 'session closed')
})
