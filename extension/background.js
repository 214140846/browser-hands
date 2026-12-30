// 保活：只靠 native messaging 连接 + 30 秒 alarm 看门狗。没有 offscreen、没有心跳、没有固定 sleep。
import { dropConnection, handle } from './dispatch.js'
import { toError } from './errors.js'
import { setBrowser } from './browser.js'

const HOST_NAME = 'com.thundermcp.host'
const RETRY_MS = [1000, 3000, 10000] // 断线后先自己重连几次；还不行就交给看门狗，免得 host 没装时一直空转
let port = null
let failures = 0

function connect() {
  if (port) return
  let p
  try {
    p = chrome.runtime.connectNative(HOST_NAME)
  } catch {
    return
  }
  port = p
  p.onMessage.addListener((msg) => onMessage(msg, p))
  p.onDisconnect.addListener(() => {
    void chrome.runtime.lastError // 读掉，避免未检查报错
    if (port !== p) return
    port = null
    dropConnection() // 等结果的那头已经没了：停下还在做的动作，别事后才点下去
    if (failures < RETRY_MS.length) setTimeout(connect, RETRY_MS[failures++])
  })
}

// 回复只发回请求来的那条连接：重连后的 host 会重新编号，发错连接就成了别人那次调用的结果
async function onMessage(msg, from) {
  failures = 0
  if (msg?.method === 'host_info') return setBrowser(msg.params?.browser)
  if (!msg || msg.id === undefined) return
  const reply = { id: msg.id }
  try {
    reply.result = await handle(msg.method, msg.params ?? {}, msg.sessionId, msg.expiresAt)
  } catch (e) {
    reply.error = toError(e)
  }
  if (port === from) from.postMessage(reply)
}

chrome.alarms.create('watchdog', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'watchdog') connect() // 断了才重连，没断什么都不做
})
chrome.runtime.onStartup.addListener(connect)
chrome.runtime.onInstalled.addListener(connect)
connect()
