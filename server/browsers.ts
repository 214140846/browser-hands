// 扫 socket 目录，握手，清死 socket
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import { callLimitMs, SERVER_GRACE_MS } from '../extension/limits.js'
import { tooLarge } from './message-size'
import { HOST_NAME, nativeHostDirs, socketDir } from './paths'

export type HelloInfo = { profileId: string; profileName: string; email?: string; platform?: string; extensionVersion: string; protocolVersion: number }

const HELLO_MS = 5000
// 发出之后才断线的，动作可能已经生效；连接早就断了的，什么都没发出去。两种要说清楚，免得代理重复做一遍
const gone = (sent: boolean) => new Error(`browser_gone: the connection to the browser was lost${sent ? ' while waiting for the result. The action may or may not have happened, so read the page before you repeat it.' : ' before this was sent, so nothing was run.'}`)
const asError = (e: { code?: string; message: string; hint?: string }) => new Error(`${e.code ?? 'error'}: ${e.message}${e.hint ? `\nHint: ${e.hint}` : ''}`)

export class Conn {
  private buf = ''
  private nextId = 1
  closed = false
  onClose?: () => void
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  constructor(private sock: Socket, readonly path: string) {
    sock.setEncoding('utf8')
    sock.on('data', (c: string) => {
      this.buf += c
      let i
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i)
        this.buf = this.buf.slice(i + 1)
        if (!line.trim()) continue
        const m = JSON.parse(line)
        const w = this.waiting.get(m.id)
        if (!w || m.event !== undefined) continue
        this.waiting.delete(m.id)
        m.error ? w.reject(asError(m.error)) : w.resolve(m.result)
      }
    })
    const fail = () => {
      this.closed = true
      this.onClose?.()
      for (const w of this.waiting.values()) w.reject(gone(true))
      this.waiting.clear()
    }
    sock.on('close', fail)
    sock.on('error', fail)
  }
  // 每个请求都有时限，比插件自己的时限略长：正常情况由插件说明卡在哪一步，这里只兜底插件整个不回话。
  // expiresAt 让插件拒绝过期才收到的请求：我们已经报错，它不能事后再点下去
  call(method: string, params: unknown = {}, sessionId?: string, ms = callLimitMs(method, params as any) + SERVER_GRACE_MS): Promise<any> {
    if (this.closed) return Promise.reject(gone(false)) // 往断开的连接写不会报错，也永远等不到回复
    const id = this.nextId++
    const limited = Number.isFinite(ms)
    const text = JSON.stringify({ id, sessionId, method, params, ...(limited && { expiresAt: Date.now() + ms }) })
    const bad = tooLarge(text)
    if (bad) return Promise.reject(asError(bad))
    return new Promise((resolve, reject) => {
      const timer = limited
        ? setTimeout(() => {
            this.waiting.delete(id)
            reject(new Error(`no_reply: the browser extension did not answer ${method} within ${ms} ms. The action may or may not have happened, so read the page before you repeat it.\nHint: If this keeps happening, ask the user to reload Browser Hands at chrome://extensions or to restart the browser.`))
          }, ms)
        : undefined
      const settle = (done: (v: any) => void) => (v: any) => (clearTimeout(timer), done(v))
      this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject) })
      this.sock.write(text + '\n')
    })
  }
  close() {
    this.sock.destroy()
  }
}

function dial(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(path)
    s.once('connect', () => resolve(s))
    s.once('error', reject)
  })
}

export type Browser = { conn: Conn; info: HelloInfo }

// 握手：问对方是谁，最多等 5 秒
export const hello = (conn: Conn): Promise<HelloInfo> => conn.call('hello', {}, undefined, HELLO_MS)

// 连上一个 socket 并握手。没人在听（残留文件，删掉）或中途断开：null；连上了但没回 hello：'silent'，说明有个浏览器在，只是还不知道是谁
export async function openSocket(path: string): Promise<Browser | 'silent' | null> {
  let sock: Socket
  try {
    sock = await dial(path)
  } catch {
    rmSync(path, { force: true })
    return null
  }
  const conn = new Conn(sock, path)
  try {
    return { conn, info: await hello(conn) }
  } catch {
    if (conn.closed) return null
    conn.close()
    return 'silent'
  }
}

const pgrep = (pattern: string) =>
  new Promise<boolean>((ok) => execFile('pgrep', ['-f', pattern], (_e, stdout) => ok((stdout ?? '').trim().length > 0)))
const chromeRunning = () => pgrep('Google Chrome|Chromium|chrome-mac|Arc\\.app/Contents/MacOS/Arc|Dia\\.app/Contents/MacOS/Dia')
// Chrome 拉起的 host：打包版 `thundermcp.mjs host` / 带插件 origin，源码版 `server/host.ts`
const hostRunning = () => pgrep('thundermcp\\.mjs (host|chrome-extension://)|server/host\\.ts')

export async function explainNoBrowser(): Promise<string> {
  const manifests = [...new Set(Object.values(nativeHostDirs))].filter((d) => existsSync(join(d, `${HOST_NAME}.json`)))
  if (!manifests.length && !process.env.JEV_SOCKET_DIR)
    return 'Cannot reach the browser: the host manifest is not installed. Run `bun run setup` in the v2 directory, then restart Chrome.'
  if (!(await chromeRunning())) return 'Cannot reach the browser: Chrome is not running. Open Chrome (with the Browser Hands extension installed).'
  if (await hostRunning()) {
    // 升级前的 host 把连接文件放在 /tmp，不会自愈，只能重启
    const legacy = `/tmp/thundermcp-${userInfo().username}`
    if (legacy !== socketDir() && existsSync(legacy) && readdirSync(legacy).some((f) => f.endsWith('.sock')))
      return `Cannot reach the browser: the running host is an old pre-upgrade version (its socket file is ${legacy}). Restart it with \`pkill -f 'thundermcp.mjs host'\`; Chrome will relaunch it.`
    return `Cannot reach the browser: the host is running but has no socket file (.sock) in ${socketDir()}. It was probably cleaned up and the host will recreate it within 5 seconds, so retry shortly. If it persists, the host and MCP may use different JEV_SOCKET_DIR values, or reload the Browser Hands extension at chrome://extensions (this restarts the host).`
  }
  return 'Cannot reach the browser: Chrome is open but no host has connected. The Browser Hands extension is probably not installed or is disabled (chrome://extensions), or the extension ID in the host manifest is wrong.'
}
