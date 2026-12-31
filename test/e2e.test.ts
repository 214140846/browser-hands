const TEST_TMP = process.env.THUNDERMCP_TEST_TMP || '/tmp/thundermcp-test'
require('node:fs').mkdirSync(TEST_TMP, { recursive: true })
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { BrowserContext } from 'playwright'
import { launchBrowser, firstJson } from './launch'
import { writeHostManifest } from '../server/install'

const root = resolve(import.meta.dir, '..')
const TMP = TEST_TMP
mkdirSync(TMP, { recursive: true })
const work = mkdtempSync(join(TMP, 'jev-e2e-'))
const userDataDir = join(work, 'profile')
const socketDir = join(work, 'sockets')
const env = { ...process.env, JEV_SOCKET_DIR: socketDir } as Record<string, string>
delete env.CLAUDE_CODE_SESSION_ID // 测试可能就跑在 Claude Code 里：不读真实会话标题
// 假的 Claude Code 配置目录：一个带标题的会话记录，给「默认名」用例
const fakeSid = '1234abcd-0000-4000-8000-000000000000'
const ccDir = join(work, 'claude-config')
mkdirSync(join(ccDir, 'projects', '-x-proj'), { recursive: true })
require('node:fs').writeFileSync(join(ccDir, 'projects', '-x-proj', `${fakeSid}.jsonl`), JSON.stringify({ type: 'ai-title', aiTitle: 'Fix login flow' }) + '\n')

let ctx: BrowserContext
let site: ReturnType<typeof Bun.serve>
let client: Client
let nmhDir = ''

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 20000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('等待超时')
    await Bun.sleep(100) // 仅测试里轮询
  }
}
const socks = () => (existsSync(socketDir) ? readdirSync(socketDir).filter((f) => f.endsWith('.sock')) : [])

beforeAll(async () => {
  site = Bun.serve({
    port: 0,
    fetch: (r) => new Response(`<title>${new URL(r.url).pathname}</title><h1>hi</h1>${r.url.endsWith('/unsaved') ? '<script>addEventListener("beforeunload", (e) => e.preventDefault())</script>' : ''}`, { headers: { 'content-type': 'text/html' } }),
  })
  // 实测：Chromium 会读 user-data-dir/NativeMessagingHosts
  nmhDir = join(userDataDir, 'NativeMessagingHosts')
  writeHostManifest(nmhDir)
  ctx = await launchBrowser(userDataDir, env)
  await (await ctx.newPage()).goto(`http://localhost:${site.port}/one`)
  await (await ctx.newPage()).goto(`http://localhost:${site.port}/two`)
  await until(() => socks().length > 0)
  client = new Client({ name: 'test', version: '0' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'server/mcp.ts')], env }))
}, 60000)

afterAll(async () => {
  await client?.close()
  await ctx?.close()
  site?.stop(true)
  await until(() => socks().length === 0, 10000).catch(() => {})
  expect(socks()).toEqual([]) // host 随 Chrome 退出并删 socket
  rmSync(work, { recursive: true, force: true })
}, 30000)

const parse = (r: any) => firstJson(r.content[0].text as string)
const sw = () => ctx.serviceWorkers()[0]
const groups = () => sw().evaluate(() => chrome.tabGroups.query({}))
const newClient = async (name: string, extra: Record<string, string> = {}) => {
  const c = new Client({ name, version: '0' })
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'server/mcp.ts')], env: { ...env, ...extra } }))
  return c
}
const groupOf = async (id: number) => (await groups()).find((g) => g.id === id)
const tabsIn = (gid: number) => sw().evaluate((g) => chrome.tabs.query({ groupId: g }), gid)

test('tabs_context_mcp 只看到本会话组里的标签', async () => {
  const r: any = await client.callTool({ name: 'tabs_context_mcp', arguments: {} })
  expect(r.isError).toBeFalsy()
  const t = r.content[0].text as string
  const { availableTabs, tabGroupId } = parse(r)
  const urls = availableTabs.map((x: any) => x.url)
  expect(availableTabs.length).toBe(1) // 主标签
  expect(urls).not.toContain(`http://localhost:${site.port}/one`)
  expect(urls).not.toContain(`http://localhost:${site.port}/two`)
  expect(t).toContain('tabId')
  const g = (await groups()).find((x) => x.id === tabGroupId)!
  expect(g.title).toMatch(new RegExp(`^(⌛|✅) ${basename(process.cwd())}`))
})

test('两个会话各有组，互相动标签被拒，一个断开另一个照跑', async () => {
  const A = await newClient('A')
  const B = await newClient('B')
  const ca = parse(await A.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  const cb = parse(await B.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  expect(ca.tabGroupId).not.toBe(cb.tabGroupId)
  const aTab = ca.availableTabs[0].tabId
  const bTab = cb.availableTabs[0].tabId
  const gs = await groups()
  const colorOf = (id: number) => gs.find((g) => g.id === id)!.color
  expect(colorOf(ca.tabGroupId)).not.toBe(colorOf(cb.tabGroupId))

  const bad: any = await A.callTool({ name: 'tabs_close_mcp', arguments: { tabId: bTab } })
  expect(bad.isError).toBe(true)
  expect(bad.content[0].text).toContain('tab_outside_group')
  expect(bad.content[0].text).toContain(String(aTab))

  // A 自己能新开标签
  const made: any = await A.callTool({ name: 'tabs_create_mcp', arguments: {} })
  expect(made.isError).toBeFalsy()
  expect(parse({ content: [{ text: made.content[0].text.split('\n\n')[1] }] }).availableTabs.length).toBe(2)

  await A.close()
  // MCP 断开：A 的组连同里面的标签一起关掉
  await until(async () => !(await groupOf(ca.tabGroupId)))
  expect(await tabsIn(ca.tabGroupId)).toEqual([])

  // B 照跑，组名不带 A 的 ✅ 被误改
  const again: any = await B.callTool({ name: 'tabs_create_mcp', arguments: {} })
  expect(again.isError).toBeFalsy()
  const bnow = (await groups()).find((g) => g.id === cb.tabGroupId)!
  expect(bnow.title).toContain(basename(process.cwd()))
  await B.close()
  await until(async () => !(await groupOf(cb.tabGroupId)))
})

test('new_window：首个标签开在自己的新窗口里并建组；已有标签再要 → 报错；断开后窗口关掉', async () => {
  const W = await newClient('W')
  const wins = () => sw().evaluate(async () => (await chrome.windows.getAll()).map((w) => w.id))
  const before = await wins()
  const c = parse(await W.callTool({ name: 'tabs_context_mcp', arguments: { new_window: true } }))
  expect(c.availableTabs.length).toBe(1)
  const [t] = await tabsIn(c.tabGroupId)
  expect(before).not.toContain(t.windowId)
  expect((await wins()).length).toBe(before.length + 1)
  const again: any = await W.callTool({ name: 'tabs_context_mcp', arguments: { new_window: true } })
  expect(again.isError).toBe(true)
  expect(again.content[0].text).toContain('tabs_close_group')
  await W.close()
  await until(async () => !(await wins()).includes(t.windowId))
  expect((await wins()).sort()).toEqual(before.sort())
})

test('组名被用户改掉会改回；组被关后只看标签不重建，createIfEmpty 或要用标签的调用才重建', async () => {
  const C = await newClient('C')
  const c1 = parse(await C.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  await sw().evaluate((gid) => chrome.tabGroups.update(gid, { title: 'hacked', color: 'grey' }), c1.tabGroupId)
  await until(async () => (await groupOf(c1.tabGroupId))?.title?.includes(basename(process.cwd())))
  await sw().evaluate((t) => chrome.tabs.remove(t), c1.availableTabs[0].tabId)
  const c2 = parse(await C.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  expect(c2.availableTabs).toEqual([])
  expect(c2.tabGroupId).toBe(-1)
  const c3 = parse(await C.callTool({ name: 'tabs_context_mcp', arguments: { createIfEmpty: true } }))
  expect(c3.availableTabs.length).toBe(1)
  expect(c3.availableTabs[0].tabId).not.toBe(c1.availableTabs[0].tabId)
  await C.close()
})

test('tabs_close_mcp 关掉最后一个标签：组消失，不补 about:blank；tabs_create_mcp 开出新组', async () => {
  const D = await newClient('D')
  const d1 = parse(await D.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  const closed: any = await D.callTool({ name: 'tabs_close_mcp', arguments: { tabId: d1.availableTabs[0].tabId } })
  expect(closed.isError).toBeFalsy()
  expect(firstJson(closed.content[0].text).availableTabs).toEqual([])
  expect(await groupOf(d1.tabGroupId)).toBeUndefined()
  const made: any = await D.callTool({ name: 'tabs_create_mcp', arguments: {} })
  expect(made.isError).toBeFalsy()
  const after = firstJson(made.content[0].text.split('\n\n')[1])
  expect(after.availableTabs.length).toBe(1)
  expect(after.tabGroupId).toBeGreaterThan(-1)
  expect(after.tabGroupId).not.toBe(d1.tabGroupId)
  await D.close()
})

test('tabs_close_group：整组关掉，会话还能接着用；默认名取 Claude Code 会话标题', async () => {
  const E = await newClient('E', { CLAUDE_CODE_SESSION_ID: fakeSid, CLAUDE_CONFIG_DIR: ccDir })
  const e1 = parse(await E.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  await E.callTool({ name: 'tabs_create_mcp', arguments: {} })
  expect((await groupOf(e1.tabGroupId))?.title).toMatch(/· Fix login flow$/)
  const r: any = await E.callTool({ name: 'tabs_close_group', arguments: {} })
  expect(r.isError).toBeFalsy()
  expect(r.content[0].text).toContain('2 tabs')
  await until(async () => !(await groupOf(e1.tabGroupId)))
  const e2 = parse(await E.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  expect(e2.availableTabs).toEqual([])
  // 要用标签的调用：先开新组（about:blank 上读不到正文会报错，这里只看组有没有回来）
  await E.callTool({ name: 'get_page_text', arguments: {} })
  const e3 = parse(await E.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  expect(e3.availableTabs.length).toBe(1)
  expect(e3.tabGroupId).not.toBe(e1.tabGroupId)
  await E.close()
})

test('service worker 重启且会话表已清空（同扩展重新加载）：清理遗留的本工具组；用户自己的组不动', async () => {
  const F = await newClient('F')
  const f1 = parse(await F.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  // 用户自己的组：同样以 ✅ 开头但没登记过，以及普通的组
  const userGroups = await sw().evaluate(async (port) => {
    const mk = async (t: string) => {
      const tab = await chrome.tabs.create({ url: `http://localhost:${port}/user`, active: false })
      const g = await chrome.tabs.group({ tabIds: [tab.id!] })
      await chrome.tabGroups.update(g, { title: t, color: 'grey' })
      return g
    }
    return [await mk('✅ my own group'), await mk('Work')]
  }, site.port)
  await F.close() // 断开 MCP 会关掉 F 的组
  await until(async () => !(await groupOf(f1.tabGroupId)))
  const G = await newClient('G')
  const g1 = parse(await G.callTool({ name: 'tabs_context_mcp', arguments: {} }))
  expect(g1.tabGroupId).toBeGreaterThan(-1)
  // 模拟扩展重新加载 / 浏览器重启：会话表（storage.session）清空，service worker 重启。
  // Playwright 里 chrome.runtime.reload() 之后扩展回不来，这里改为清会话表后用 CDP 停掉 worker，等它被唤醒
  await sw().evaluate(() => chrome.storage.session.clear())
  const page = await ctx.newPage()
  const cdp = await ctx.newCDPSession(page)
  const { targetInfos } = await cdp.send('Target.getTargets')
  const worker = targetInfos.find((t: any) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'))!
  await cdp.send('Target.closeTarget', { targetId: worker.targetId })
  await page.close()
  await until(async () => {
    const w = ctx.serviceWorkers()[0]
    if (!w) return false
    try {
      return !(await w.evaluate((gid) => chrome.tabGroups.query({}).then((gs) => gs.some((g) => g.id === gid)), g1.tabGroupId))
    } catch {
      return false
    }
  }, 45000)
  const left = await sw().evaluate(() => chrome.tabGroups.query({}))
  for (const id of userGroups) expect(left.some((g: any) => g.id === id)).toBe(true)
  await G.close()
}, 90000)

test('socket 目录 0700、socket 0600', async () => {
  const { statSync } = await import('node:fs')
  expect(statSync(socketDir).mode & 0o777).toBe(0o700)
  expect(statSync(join(socketDir, socks()[0])).mode & 0o777).toBe(0o600)
})

test('没有浏览器时报清楚原因', async () => {
  const c = new Client({ name: 'x', version: '0' })
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'server/mcp.ts')], env: { ...env, JEV_SOCKET_DIR: join(work, 'empty') } }))
  const r: any = await c.callTool({ name: 'tabs_context_mcp', arguments: {} })
  expect(r.isError).toBe(true)
  expect(r.content[0].text).toContain('Cannot reach the browser')
  await c.close()
})

test('页面有未保存内容、关不掉：如实说还开着，标签仍归本会话；丢弃内容后能关掉', async () => {
  ctx.on('dialog', () => {}) // 不让测试框架代答离开确认框
  const U = await newClient('U')
  const { tabGroupId, initialTabId: main } = parse(await U.callTool({ name: 'tabs_context_mcp', arguments: { createIfEmpty: true } }))
  const extra = Number(/tabId (\d+)/.exec(((await U.callTool({ name: 'tabs_create_mcp', arguments: {} })) as any).content[0].text)![1])
  await U.callTool({ name: 'navigate', arguments: { tabId: main, url: `http://localhost:${site.port}/unsaved` } })
  await U.callTool({ name: 'computer', arguments: { tabId: main, action: 'left_click', coordinate: [20, 20] } }) // 收到过真实输入，浏览器才会弹框
  const said = async (name: string, args = {}) => ((await U.callTool({ name, arguments: args })) as any).content[0].text as string

  const t = await said('tabs_close_group')
  expect(t).toContain(`Closed: ${extra}.`)
  expect(t).toContain(`Still open: ${main}.`)
  expect((await tabsIn(tabGroupId)).map((x) => x.id)).toEqual([main])
  expect(await said('tabs_close_mcp', { tabId: main })).toStartWith('tab_not_closed')

  await said('navigate', { tabId: main, url: `http://localhost:${site.port}/one`, force: true })
  expect(await said('tabs_close_group')).toStartWith('Closed your tab group (1 tab')
  expect(await tabsIn(tabGroupId)).toEqual([])
  await U.close()
}, 60000)

test('会话结束时页面拒绝关闭：只问一次，标签留给用户，组标题换成 ❗', async () => {
  ctx.on('dialog', () => {})
  const V = await newClient('V')
  const { tabGroupId, initialTabId: main } = parse(await V.callTool({ name: 'tabs_context_mcp', arguments: { new_window: true } }))
  await V.callTool({ name: 'navigate', arguments: { tabId: main, url: `http://localhost:${site.port}/unsaved` } })
  await V.callTool({ name: 'computer', arguments: { tabId: main, action: 'left_click', coordinate: [20, 20] } })
  await V.close()
  await until(async () => (await groupOf(tabGroupId))?.title?.startsWith('❗ '), 15000)
  expect((await tabsIn(tabGroupId)).map((x) => x.id)).toEqual([main])
}, 60000)
