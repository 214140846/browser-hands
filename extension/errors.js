// 错误归一模块：把各种来源的异常统一成「错误码 + 说明 + 建议」三件套。

// 页面脚本注入的等待上限（毫秒）
export const INJECT_TIMEOUT_MS = 30000

// 兜底码：只表示出错，不表示原因，需要再看报错正文
const GENERIC_CODES = new Set(['internal', 'computer_action_failed', 'tool_execution_exception'])

// Chrome / CDP 原生报错规则，按规格第 3 节行序排列（区分大小写）
const NATIVE_RULES = [
  ['tab_not_found', [/No tab with (?:given )?id:? ?\d+/]],
  ['debugger_detached', [/Debugger is not attached to the tab/, /Detached while handling command/]],
  ['page_navigated_or_closed', [
    /Inspected target navigated or closed/,
    /Execution context was destroyed/,
    /Cannot find default execution context/,
    /Cannot find context with specified id/,
    /Promise was collected/,
    /Frame with ID \d+ was removed/,
    /The frame was removed/,
    /The tab was closed/,
  ]],
  ['js_result_not_serializable', [/Object reference chain is too long/, /Object couldn't be returned by value/]],
  ['blocked_by_other_extension', [/Cannot access a chrome-extension:\/\/ URL of different extension/]],
  ['debugger_attach_failed', [/Another debugger is already attached/, /Cannot attach to this target/]],
  ['chrome_protected_page', [/Cannot access a chrome:\/\/ URL/, /The extensions gallery cannot be scripted/]],
  ['navigate_no_history', [/Cannot find a (?:next|previous) page in history/]],
]

// 错误码 → 给代理看的中文建议
const HINTS = {
  navigated_away: 'The tab navigated to another site during the call, so the action was not run. Check where the tab is now (read_page / tabs_context_mcp) before continuing.',
  ref_stale: 'The element this ref pointed to is gone. Get a fresh ref with read_page or find.',
  tab_outside_group: 'This tab is not in the session tab group. List usable tabs with tabs_context_mcp, or open one with tabs_create_mcp.',
  tab_not_closed: 'answer_dialog cannot answer this, and tabs_close_group does not try this tab again. To discard the changes, call tabs_close_mcp on this tab again. If it still stays open, open any page in it with navigate and force: true, then close it once more. If they may matter to the user, leave the tab open and tell the user: it stays open after your session ends.',
  tab_not_found: 'Tab not found, probably closed. Use tabs_context_mcp to see current tab ids.',
  debugger_detached: 'The debugger connection dropped (e.g. the user opened DevTools). Retry once.',
  debugger_attach_failed: 'Cannot attach the debugger. Close DevTools on this tab, or check for another debugging tool using it.',
  page_navigated_or_closed: 'The page navigated or closed mid-action. Run read_page to get the current page first.',
  page_loading: 'The page is still loading, navigating or busy. Read the page before you repeat a click or typing: it may have taken effect.',
  dialog_opened: 'Read the text, then call answer_dialog in a separate call with this dialogId. accept: true presses OK for the user and may be irreversible, such as deleting data. If the user did not clearly ask for that result, use accept: false or ask the user first.',
  dialog_blocking: 'Read the text, then call answer_dialog in a separate call with this dialogId, and run this action again afterwards if it is still needed. accept: true presses OK for the user and may be irreversible, such as deleting data. If the user did not clearly ask for that result, use accept: false or ask the user first.',
  dialog_changed: 'Read the text of the dialog that is open now and decide again. Do not reuse the earlier decision.',
  dialog_closed: 'The browser may have closed it, possibly because the tab is not in front, or the user did. Read the page to see what happened. If the dialog has to be answered, ask the user to bring the tab to the front first.',
  dialog_not_open: 'The user or the browser may have closed it. Read the page to see the current state before acting again.',
  chrome_protected_page: 'Built-in browser pages cannot be controlled. Navigate to an http(s) page first.',
  blocked_by_other_extension: 'This page is protected by another extension and cannot be controlled.',
  cdp_timeout: 'The page may be unresponsive. Read it before you repeat anything: the action may have taken effect. If it stays unresponsive, reload it with navigate.',
  browser_timeout: 'The browser itself did not answer. Read the page before you repeat anything, then retry. If it keeps happening, ask the user to restart the browser.',
  call_timeout: 'Read the page to see what already took effect, then do only what is still needed.',
  call_expired: 'The extension was busy or asleep. Nothing happened, so it is safe to send the call again.',
  tab_discarded: 'The browser unloaded this background tab to save memory. Reload it with navigate, then read the page again: old refs and coordinates no longer work.',
  input_invalid: 'Invalid input value. Fix it using the format or options given in the error.',
  element_unsupported: 'The target is not a fillable form control. Use read_page to find the input, select or textarea.',
  element_not_visible: 'The element is hidden or collapsed. Open the menu or section that contains it, or act on its visible label instead; a hidden checkbox, select or text field can still be set with form_input.',
  element_not_editable: 'The target is disabled or read-only. Meet the page conditions that enable it first.',
  navigate_beforeunload_blocked: 'The page blocked leaving because of unsaved changes. Deal with them first, or pass force: true to discard them and leave.',
  navigate_no_history: 'No page to go back or forward to in history.',
  navigate_load_failed: 'Page failed to load (bad URL, network error or certificate problem). Check the URL and retry.',
  coordinate_out_of_bounds: 'The coordinate is outside the viewport. Pick a point again using the screenshot size.',
  injected_script_failed: 'The injected page script failed, possibly because the page is navigating. Retry once.',
  invalid_params: 'Invalid parameters. Fix them using the error message.',
  unknown_method: 'Unknown method. Make sure the MCP server and extension versions match.',
}

// CDP 把错误包成 {"code":<整数>,"message":"...，只认开头这段前缀
const CDP_PREFIX = /^\{"code":-?\d+,"message":"/

// 取报错正文：Error 用 message，其余转字符串，null / undefined 为空串
const bodyOf = (e) => {
  const raw = e instanceof Error ? e.message : e == null ? '' : String(e)
  return raw.replace(CDP_PREFIX, '')
}

// 在正文里按行序找第一类匹配；atStart 为真时只认开头
const classify = (text, atStart) => {
  for (const [code, patterns] of NATIVE_RULES) {
    for (const re of patterns) {
      const m = re.exec(text)
      if (m && (!atStart || m.index === 0)) return code
    }
  }
  return null
}

export const errorCode = (e) => {
  const own = e == null ? undefined : e.code
  // 自带具体码：原样返回，不看正文
  if (own && !GENERIC_CODES.has(own)) return own
  const text = bodyOf(e)
  // 自带兜底码：正文任意位置可归类
  if (own) return classify(text, false) ?? own
  // 没带码：只认开头
  return classify(text, true) ?? 'internal'
}

export const toError = (e) => {
  const code = errorCode(e)
  const hasMessage = e != null && e.message !== undefined
  const message = String(hasMessage ? e.message : e)
  let hint = e != null && e.hint != null ? e.hint : undefined
  if (hint === undefined && typeof code === 'string' && Object.hasOwn(HINTS, code)) hint = HINTS[code]
  const out = { code, message }
  if (hint !== undefined && hint !== '') out.hint = hint
  return out
}

export const pageLoadingError = (ms) => {
  const err = new Error(
    `Page script did not respond within ${ms}ms; the page is probably busy or still navigating (possibly from the previous action). Retry shortly.`,
  )
  err.code = 'page_loading'
  return err
}

export const withTimeout = (promise, ms, makeError) => {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError(ms)), ms)
  })
  // 不论原 promise 成败，都清掉计时器
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
