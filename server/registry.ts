// 浏览器注册表：一个 socket 一个浏览器。fs.watch 目录变化，每次调用前再补扫一次（合并成一次扫描）。
// 选浏览器的原则：agent 没明确知道是哪个，就不操作。换错浏览器等于用错账号，所以选定之后绝不自己换。
import { existsSync, mkdirSync, readdirSync, watch } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { hello, openSocket, type Browser } from './browsers'
import { socketDir } from './paths'

const browsers = new Map<string, Browser>() // socket 路径 -> 浏览器
let inflight: Promise<void> | null = null
let watching = false
let selected = '' // profileId。选过、想选但还没连上、只有一个时自动用上的，都记在这里；只有再选才会变
let current: Browser | null = null // 正在用的那条连接。它在就一直用它；断了之后，编号相同的还要看是不是同一个浏览器
let silent = 0 // 连上了但没回 hello 的浏览器数
const twins = new Set<string>() // 出现过两个浏览器同时在线、编号却相同的 profileId（复制用户目录会这样）；重新选才清掉

async function scan() {
  let quiet = 0
  const dir = socketDir()
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.sock')) : []
  await Promise.all(
    files.map(async (f) => {
      const path = join(dir, f)
      if (browsers.has(path)) return
      const b = await openSocket(path)
      if (b === 'silent') quiet++
      if (!b || b === 'silent') return
      const twin = online().find((x) => x.info.profileId === b.info.profileId)
      browsers.set(path, b)
      b.conn.onClose = () => browsers.get(path) === b && browsers.delete(path)
      // 问一声原来那个：同一个浏览器重连时，旧连接正在断开，问完就断了；还连着的，才是真有两个
      if (!twin) return
      await hello(twin.conn).catch(() => {})
      if (!twin.conn.closed) twins.add(b.info.profileId)
    }),
  )
  silent = quiet
}

export function refresh() {
  if (!watching) {
    watching = true
    const dir = socketDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    watch(dir, () => void refresh().catch(() => {})).on('error', () => {})
  }
  return (inflight ??= scan().finally(() => (inflight = null)))
}

// 调用工具前用这个：先补扫一次。正在用的浏览器在线就不等扫完，别的浏览器不回话不能拖慢它
export function ready() {
  const job = refresh()
  if (!inUse()) return job
  job.catch(() => {})
  return Promise.resolve()
}

const inUse = () => (current && !current.conn.closed ? current : null)

export const online = () => [...browsers.values()].filter((b) => !b.conn.closed)

// 名称取值：用户起的名称 → 邮箱 → deviceId 前缀
export const browserName = (i: { profileId: string; profileName?: string; email?: string }) => i.profileName || i.email || i.profileId.slice(0, 8)

// 重新握手一次，拿最新的名称 / 邮箱（改名不用重启）
export async function refreshInfo() {
  await Promise.all(
    online().map((b) =>
      hello(b.conn).then(
        (info) => {
          // 同一条连接就是同一个浏览器：编号变了（首次安装时几个会话同时握手），选择跟着变
          if (b === current) selected = info.profileId
          b.info = info
        },
        () => {},
      ),
    ),
  )
}

// 正在用的那条断了，编号相同的这个能不能当成它接着用
const otherAccount = (b?: Browser) => !!(b?.info.email && current?.info.email && b.info.email !== current.info.email)
const resumes = (b: Browser) => b.info.profileId === selected && !twins.has(selected) && !otherAccount(b)

const silentNote = () => (silent ? `${silent} more connected ${silent > 1 ? 'browsers' : 'browser'} did not answer, so it is not known which ${silent > 1 ? 'they are' : 'one it is'}.` : '')

export function describe(list = online()) {
  const rows = list.map((b) => ({
    deviceId: b.info.profileId,
    name: browserName(b.info),
    email: b.info.email ?? '',
    osPlatform: b.info.platform ?? '',
    isLocal: true,
    onThisComputer: true,
    inUse: inUse() ? b === current : resumes(b),
    extensionVersion: b.info.extensionVersion,
  }))
  const lines = rows.map((r) => `  • ${r.name}${r.email && r.email !== r.name ? ` <${r.email}>` : ''} (deviceId ${r.deviceId}, ${r.osPlatform})${r.inUse ? ' [current]' : ''}`)
  return `${JSON.stringify({ browsers: rows })}\n\nOnline browsers:\n${lines.join('\n') || '  (none)'}${silent ? `\n${silentNote()}` : ''}`
}

const twinError = (id: string) => `Two browsers were online with the same deviceId ${id}, so it is not clear which one you want, and nothing was run. This happens when a browser profile was copied. Either call switch_browser, so that the user clicks Connect in the right one, or ask the user to close one of them and then call select_browser again. To fix it for good, remove and reinstall the extension in one of them.`

function use(b: Browser) {
  selected = b.info.profileId
  return (current = b)
}

// 不在线也先记下：agent 已经说了要用哪个，等它连上再用，不能回退到别的
export function select(deviceId: string) {
  const same = online().filter((x) => x.info.profileId === deviceId)
  if (same.length === 1) return void (twins.delete(deviceId), use(same[0]))
  if (selected !== deviceId || same.length) current = null
  selected = deviceId
  if (same.length) throw new Error((twins.add(deviceId), twinError(deviceId)))
  throw new Error(`No online browser with deviceId ${deviceId}. It is remembered: later calls use it once it connects, and fail until then. To use another browser, call select_browser with its deviceId.`)
}

// 给每个在线插件发连接请求，第一个点 Connect 的被选中；超时（一次性计时）返回 null
export async function switchBrowser(timeoutMs: number): Promise<Browser | null> {
  const list = online()
  const requestId = randomBytes(6).toString('hex')
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<null>((res) => (timer = setTimeout(() => res(null), timeoutMs)))
  const clicks = list.map((b) =>
    b.conn.call('connect_request', { requestId }, undefined, timeoutMs).then(
      (r) => (r?.connected ? { b, name: r.profileName as string } : new Promise<never>(() => {})), // 取消/关窗：不算赢
      () => new Promise<never>(() => {}),
    ),
  )
  const won = await Promise.race([timeout, ...clicks])
  clearTimeout(timer!)
  for (const b of list) if (!won || b !== won.b) b.conn.call('connect_cancel', { requestId }).catch(() => {})
  if (!won) return null
  if (won.name) won.b.info.profileName = won.name
  return use(won.b)
}

// none：一个都不在线。error 非空时两样都要告诉调用方
export type Pick = { browser: Browser } | { error: string; code?: string; none?: boolean }

export function pick(): Pick {
  const list = online()
  if (selected) {
    const now = inUse()
    if (now) return { browser: now }
    if (twins.has(selected)) return { code: 'select_browser', error: `select_browser: ${twinError(selected)}\n${describe(list)}` }
    const b = list.find((x) => x.info.profileId === selected)
    if (otherAccount(b)) return { code: 'select_browser', error: `select_browser: the browser with deviceId ${selected} is back, but it is signed in to a different account (${b!.info.email}, before ${current!.info.email}). It may be another browser with a copied profile, so nothing was run. If it is the one you want, choose it with select_browser.\n${describe(list)}` }
    if (b) return { browser: use(b) }
    const who = current ? `"${browserName(current.info)}" (deviceId ${selected})` : `with deviceId ${selected}`
    return {
      code: 'browser_gone',
      none: !list.length && !silent,
      error: `browser_gone: the browser in use, ${who}, is not connected, so nothing was run. No other browser is used in its place. Either wait for it to reconnect, then retry (it is picked up again by itself), or call list_connected_browsers and choose another one with select_browser. A reinstalled extension gets a new deviceId, so select it again too.\n${describe(list)}`,
    }
  }
  if (list.length === 1 && !silent) {
    const id = list[0].info.profileId
    return twins.has(id) ? { code: 'select_browser', error: `select_browser: ${twinError(id)}\n${describe(list)}` } : { browser: use(list[0]) }
  }
  if (!list.length && !silent) return { error: '', none: true }
  if (silent) return { code: 'select_browser', error: `select_browser: ${silentNote()} Nothing was run, because it may be the one you want. Retry in a few seconds, or call list_connected_browsers and choose one with select_browser.\n${describe(list)}` }
  return { code: 'select_browser', error: `${list.length} browsers are online. Check them with list_connected_browsers, then pick one with select_browser.\n${describe(list)}` }
}
