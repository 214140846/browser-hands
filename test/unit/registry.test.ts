// registry 单测：agent 没明确知道是哪个浏览器，就不操作。假浏览器 = 真 unix socket + 会（或不会）回 hello 的服务
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

const work = mkdtempSync('/tmp/bh-reg-') // unix socket 路径有长度上限，不能放太深
let dir = ''
let n = 0
let R: any
let clicks = '' // switch_browser 时用户在哪个浏览器里点 Connect
const servers = new Set<{ close: () => Promise<void> }>()

function browser(file: string, id: string, answers = true, name = `名${id}`, email = '') {
  const conns = new Set<Socket>()
  const server: Server = createServer((c) => {
    conns.add(c)
    c.on('error', () => {})
    c.on('data', (d) => {
      for (const line of d.toString().split('\n')) {
        if (!line) continue
        const m = JSON.parse(line)
        if (m.method === 'connect_request') c.write(JSON.stringify({ id: m.id, result: { connected: name === clicks, profileName: name } }) + '\n')
        if (me.answers && m.method === 'hello') c.write(JSON.stringify({ id: m.id, result: { profileId: me.id, profileName: name, email: me.email, extensionVersion: '1', protocolVersion: 1 } }) + '\n')
      }
    })
  })
  const path = join(dir, `${file}.sock`)
  const me = {
    id,
    email,
    answers,
    ready: new Promise<void>((r) => server.listen(path, r)),
    close: () => new Promise<void>((r) => {
      servers.delete(me)
      for (const c of conns) c.destroy()
      server.close(() => (rmSync(path, { force: true }), r()))
    }),
  }
  servers.add(me)
  return me.ready.then(() => me)
}
const pick = async () => (await R.refresh(), R.pick())
const picked = async () => { const p = await pick(); return p.browser?.info.profileId ?? p.code ?? (p.none ? 'none' : '?') }

beforeEach(async () => {
  clicks = ''
  dir = process.env.JEV_SOCKET_DIR = mkdtempSync(join(work, 's'))
  R = await import(`../../server/registry.ts?${++n}`) // 每条用例一份新状态，等于一个新的 MCP 进程
})
afterEach(async () => { for (const s of [...servers]) await s.close() })
afterAll(() => rmSync(work, { recursive: true, force: true }))

test('只有一个在线：自动用它', async () => {
  await browser('1', 'A')
  expect(await picked()).toBe('A')
})
test('两个在线、没选过：不自动选', async () => {
  await browser('1', 'A'); await browser('2', 'B')
  expect(await picked()).toBe('select_browser')
})
test('选过的断线后：一直报错，不换到剩下的那个；报错写清两条出路', async () => {
  const a = await browser('1', 'A'); await browser('2', 'B')
  await R.refresh(); R.select('A')
  expect(await picked()).toBe('A')
  await a.close(); await Bun.sleep(20)
  for (let i = 0; i < 3; i++) expect(await picked()).toBe('browser_gone')
  const { error } = await pick()
  expect(error).toStartWith('browser_gone')
  for (const s of ['名A', 'deviceId A', 'reconnect', 'list_connected_browsers', 'select_browser']) expect(error).toContain(s)
})
test('选过的断线后又连上（换了 socket 文件）：自动接回', async () => {
  const a = await browser('1', 'A'); await browser('2', 'B')
  await R.refresh(); R.select('A')
  await a.close(); await Bun.sleep(20)
  expect(await picked()).toBe('browser_gone')
  await browser('3', 'A')
  expect(await picked()).toBe('A')
})
test('断线后重新选另一个：用新选的', async () => {
  const a = await browser('1', 'A'); await browser('2', 'B')
  await R.refresh(); R.select('A')
  await a.close(); await Bun.sleep(20)
  await R.refresh(); R.select('B')
  expect(await picked()).toBe('B')
})
test('自动选中的也算选过：断线后另一个单独上线，不悄悄换过去', async () => {
  const a = await browser('1', 'A')
  expect(await picked()).toBe('A')
  await a.close(); await browser('2', 'B'); await Bun.sleep(20)
  expect(await picked()).toBe('browser_gone')
  expect(await picked()).toBe('browser_gone')
})
test('自动选中之后又来一个：接着用原来的', async () => {
  await browser('1', 'A')
  expect(await picked()).toBe('A')
  await browser('2', 'B')
  expect(await picked()).toBe('A')
})
test('选过的断线、一个都不在线：标明 none，调用方好补上排查说明', async () => {
  const a = await browser('1', 'A')
  expect(await picked()).toBe('A')
  await a.close(); await Bun.sleep(20)
  expect(await pick()).toMatchObject({ code: 'browser_gone', none: true })
})
test('没选上（还没连上来）：记住想选谁，不回退到在线的那个；等它连上就用它', async () => {
  await browser('2', 'B')
  await R.refresh()
  expect(() => R.select('A')).toThrow('No online browser with deviceId A')
  expect(await picked()).toBe('browser_gone')
  expect((await pick()).error).toContain('deviceId A')
  await browser('1', 'A')
  expect(await picked()).toBe('A')
})
test('有浏览器连上了但没回话：不自动用另一个，说明原因；它回话之后按两个在线处理', async () => {
  const a = await browser('1', 'A', false); await browser('2', 'B')
  const p = await pick()
  expect(p.code).toBe('select_browser')
  expect(p.error).toContain('did not answer')
  await R.refresh(); expect(R.describe()).toContain('did not answer')
  a.answers = true
  expect(await picked()).toBe('select_browser')
  expect(R.online().length).toBe(2)
  expect(R.describe()).not.toContain('did not answer')
}, 30000)
test('没回话的那个在场时，明确选过的照用', async () => {
  await browser('1', 'A', false); await browser('2', 'B')
  await R.refresh(); R.select('B')
  expect(await picked()).toBe('B')
}, 30000)
test('唯一的浏览器连上了但没回话：说它没回话，不说没有浏览器', async () => {
  await browser('1', 'A', false)
  const p = await pick()
  expect(p.none).toBeFalsy()
  expect(p.error).toContain('did not answer')
}, 30000)
test('残留的 socket 文件（没人在听）不算数：只开一个浏览器的人照样自动选', async () => {
  const dead = join(dir, '9.sock')
  writeFileSync(dead, '')
  await browser('1', 'A')
  expect(await picked()).toBe('A')
  expect(existsSync(dead)).toBe(false)
})
test('握手到一半就断开的不算「没回话」', async () => {
  const s = createServer((c) => c.destroy())
  await new Promise<void>((r) => s.listen(join(dir, '8.sock'), r))
  await browser('1', 'A')
  expect(await picked()).toBe('A')
  s.close()
})
test('同一条连接上编号变了（首次安装时几个会话同时握手）：还是同一个浏览器，接着用', async () => {
  const a = await browser('1', 'A')
  expect(await picked()).toBe('A')
  a.id = 'A2'
  await R.refreshInfo() // = agent 调 list_connected_browsers
  expect(await picked()).toBe('A2')
  expect(R.describe()).toContain('[current]')
})
test('两个浏览器编号相同（复制出来的用户目录）：正在用的接着用；它断了不悄悄用剩下的，重新选了才用', async () => {
  const work1 = await browser('1', 'X', true, '工作号')
  expect(await picked()).toBe('X')
  await browser('2', 'X', true, '私人号')
  for (let i = 0; i < 2; i++) expect((await pick()).browser.info.profileName).toBe('工作号') // 这条连接一直在，没有歧义
  await work1.close(); await Bun.sleep(20)
  for (let i = 0; i < 2; i++) {
    const p = await pick()
    expect(p.code).toBe('select_browser')
    expect(p.error).toContain('same deviceId')
  }
  R.select('X')
  expect((await pick()).browser.info.profileName).toBe('私人号')
})
test('按编号选，但两个在线的编号都是它：分不清，报错，之后也不执行', async () => {
  await browser('1', 'X', true, '工作号'); await browser('2', 'X', true, '私人号')
  await R.refresh()
  expect(() => R.select('X')).toThrow('same deviceId')
  expect(await picked()).toBe('select_browser')
})
test('编号重复的两个都关了：这时选它，先连上来的那个仍不悄悄用', async () => {
  const a = await browser('1', 'X', true, '工作号'); const b = await browser('2', 'X', true, '私人号')
  await R.refresh()
  expect(() => R.select('X')).toThrow('switch_browser')
  await a.close(); await b.close(); await Bun.sleep(20)
  expect(() => R.select('X')).toThrow('No online browser')
  await browser('3', 'X', true, '私人号')
  expect(await picked()).toBe('select_browser')
  R.select('X')
  expect(await picked()).toBe('X')
})
test('编号相同，但用户在窗口里亲手点了 Connect：就用点的那个', async () => {
  await browser('1', 'X', true, '工作号'); await browser('2', 'X', true, '私人号')
  await R.refresh()
  clicks = '私人号'
  expect((await R.switchBrowser(2000)).info.profileName).toBe('私人号')
  for (let i = 0; i < 2; i++) expect((await pick()).browser.info.profileName).toBe('私人号')
})
test('正在用的那个一时没回话、复制品这时连上来：连接还在就不算重连，断了之后照样不换', async () => {
  const a = await browser('1', 'X', true, '工作号')
  expect(await picked()).toBe('X')
  a.answers = false
  await browser('2', 'X', true, '私人号')
  await R.refresh()
  await a.close(); await Bun.sleep(20)
  expect(await picked()).toBe('select_browser')
}, 30000)
test('同一个浏览器重连（旧连接已断）：自动接回，不当成两个浏览器', async () => {
  const old = await browser('1', 'A')
  expect(await picked()).toBe('A')
  old.answers = false
  setTimeout(() => void old.close(), 200) // 旧 host 正在退出：问它时没回，随后连接断开
  await browser('2', 'A')
  await R.refresh()
  expect(await picked()).toBe('A')
}, 30000)
test('断开后连上来的编号相同、登录的账号却不同：不当成原来那个', async () => {
  const a = await browser('1', 'X', true, '甲', 'work@example.com')
  expect(await picked()).toBe('X')
  await a.close(); await browser('2', 'X', true, '乙', 'me@example.com'); await Bun.sleep(20)
  const p = await pick()
  expect(p.code).toBe('select_browser')
  expect(p.error).toContain('different account')
  expect(p.error).not.toContain('[current]')
  R.select('X')
  expect(await picked()).toBe('X')
})
test('正在用的那个在线：别的浏览器不回话，不拖慢它', async () => {
  await browser('1', 'A'); await R.ready(); R.select('A')
  await browser('2', 'B', false)
  const t = Date.now()
  await R.ready()
  expect(R.pick().browser.info.profileId).toBe('A')
  expect(Date.now() - t).toBeLessThan(500)
}, 30000)
