// 调试器实在挂不上时的兜底：在页面里派发模拟事件（isTrusted 为 false，部分网站不认）。
// 参考老版 extension/lib/driver.js 的 domHover / domFill / domKey / scroll 思路。
import { KEYS } from './keys.js'
import { checkAbort } from './abort.js'
import { inject, timeLeft } from './inject.js'

function pageOp(op, a, until) {
  if (Date.now() > until) return // 迟到：扩展已放弃等待并报错，不能事后再点
  // 落在同源 iframe 上就钻进去（坐标换成 iframe 内部的）；跨源进不去，停在 iframe 元素上
  const at = (x, y) => {
    let doc = document
    let el = doc.elementFromPoint(x, y) ?? doc.body
    while (el.tagName === 'IFRAME' && el.contentDocument) {
      const r = el.getBoundingClientRect()
      x -= r.left + el.clientLeft
      y -= r.top + el.clientTop
      doc = el.contentDocument
      el = doc.elementFromPoint(x, y) ?? doc.body
    }
    return el
  }
  const mouse = (el, type, x, y, extra = {}) =>
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, ...extra }))
  if (op === 'press') {
    const el = at(a.x, a.y)
    window.__jevPressed = el // 松开时用同一个元素
    if (a.nth === 1) mouse(el, 'mousemove', a.x, a.y)
    mouse(el, 'mousedown', a.x, a.y, { button: a.button, detail: a.nth })
    if (a.button === 0) el.focus?.()
  } else if (op === 'release') {
    const el = window.__jevPressed
    delete window.__jevPressed
    if (!el) return // 页面已经换了
    mouse(el, 'mouseup', a.x, a.y, { button: a.button, detail: a.nth })
    if (a.button === 2) mouse(el, 'contextmenu', a.x, a.y, { button: 2 })
    else {
      mouse(el, 'click', a.x, a.y, { detail: a.nth })
      if (a.nth === 2) mouse(el, 'dblclick', a.x, a.y, { detail: 2 })
    }
  } else if (op === 'hover') {
    const el = at(a.x, a.y)
    mouse(el, 'mouseover', a.x, a.y)
    mouse(el, 'mouseenter', a.x, a.y, { bubbles: false })
    mouse(el, 'mousemove', a.x, a.y)
  } else if (op === 'text') {
    const el = document.activeElement
    if (el && 'value' in el) {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set
      const v = el.value.slice(0, el.selectionStart ?? el.value.length) + a.text + el.value.slice(el.selectionEnd ?? el.value.length)
      setter ? setter.call(el, v) : (el.value = v)
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: a.text, inputType: 'insertText' }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else if (el?.isContentEditable) document.execCommand('insertText', false, a.text)
  } else if (op === 'key') {
    const el = document.activeElement ?? document.body
    const init = { key: a.key, code: a.code, keyCode: a.keyCode, bubbles: true, cancelable: true, ...a.mods }
    el.dispatchEvent(new KeyboardEvent('keydown', init))
    if (a.key === 'Enter' && el.form) el.form.requestSubmit?.()
    el.dispatchEvent(new KeyboardEvent('keyup', init))
  } else if (op === 'wheel') {
    const el = at(a.x, a.y)
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: a.x, clientY: a.y, deltaX: a.dx, deltaY: a.dy }))
    let n = el
    while (n && n !== document.documentElement) {
      const o = getComputedStyle(n).overflowY
      if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight) break
      n = n.parentElement
    }
    ;(n && n !== document.documentElement ? n : document.scrollingElement).scrollBy(a.dx, a.dy)
  }
}

const run = (tabId, op, a, signal) => inject({ target: { tabId }, world: 'MAIN', func: pageOp, args: (until) => [op, a, until] }, timeLeft(signal))

// 按下和松开分两次注入：按下可能让页面弹窗，写在一段脚本里的话，弹窗一关就会接着点下去
export async function domClick(tabId, x, y, button, count, before, signal) {
  await before?.()
  for (let nth = 1; nth <= count; nth++) {
    const step = { x, y, button: button === 'right' ? 2 : 0, nth }
    await run(tabId, 'press', step, signal)
    checkAbort(signal)
    await run(tabId, 'release', step, signal)
  }
}
export const domHover = (tabId, x, y, signal) => run(tabId, 'hover', { x, y }, signal)
export const domWheel = (tabId, x, y, dx, dy, signal) => run(tabId, 'wheel', { x, y, dx, dy }, signal)
export const domText = (tabId, text, signal) => run(tabId, 'text', { text }, signal)
export async function domKey(tabId, chord, signal) {
  const parts = chord.split('+')
  const name = parts.pop()
  const mods = {}
  for (const p of parts.map((x) => x.toLowerCase())) {
    if (p === 'shift') mods.shiftKey = true
    else if (p === 'alt') mods.altKey = true
    else if (p === 'ctrl' || p === 'control') mods.ctrlKey = true
    else mods.metaKey = true
  }
  const k = KEYS[name.toLowerCase()] ?? { key: name, code: '', keyCode: 0 }
  return run(tabId, 'key', { key: k.key ?? name, code: k.code, keyCode: k.keyCode ?? 0, mods }, signal)
}
