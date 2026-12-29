// server 到插件的连接：每个请求都有结果 —— 插件不回话、连接断开、往已断开的连接写，都要很快报错
import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'

const base = process.env.THUNDERMCP_TEST_TMP || '/tmp/thundermcp-test'
mkdirSync(base, { recursive: true })
const dir = mkdtempSync(join(base, 'conn-'))
process.env.JEV_SOCKET_DIR = dir
const { openSocket } = await import('../../server/browsers.ts')

const servers: any[] = []
afterAll(() => {
  for (const s of servers) s.close()
  rmSync(dir, { recursive: true, force: true })
})
const fakeHost = async (name: string, onMsg: (m: any, sock: Socket) => void) => {
  const socks: Socket[] = []
  const srv = createServer((s) => {
    socks.push(s)
    let buf = ''
    s.on('data', (c) => {
      buf += c
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        const m = JSON.parse(buf.slice(0, i))
        m.method === 'hello' ? s.write(`${JSON.stringify({ id: m.id, result: { profileId: name } })}\n`) : onMsg(m, s)
      }
    })
    s.on('error', () => {})
  })
  servers.push(srv)
  const path = join(dir, `${name}.sock`)
  await new Promise<void>((r) => srv.listen(path, r))
  const b = await openSocket(path)
  return { conn: b!.conn, socks }
}
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p.then((v) => ({ v }), (e) => ({ e: String(e.message) })), Bun.sleep(ms).then(() => ({ hang: true }))]) as Promise<any>

test('插件收了请求不回话：到时报 no_reply，后面的请求不受影响', async () => {
  const seen: any[] = []
  const { conn } = await fakeHost('silent', (m, s) => { seen.push(m); if (m.method !== 'stuck') s.write(`${JSON.stringify({ id: m.id, result: 'fine' })}\n`) })
  const t = Date.now()
  const r = await within(conn.call('stuck', {}, 'S', 100), 1500)
  expect(r.e).toStartWith('no_reply: the browser extension did not answer stuck within 100 ms.')
  expect(seen[0].expiresAt).toBeGreaterThanOrEqual(t + 100) // 插件据此拒绝过期才收到的请求
  expect(await within(conn.call('next', {}, 'S'), 1500)).toEqual({ v: 'fine' })
  conn.close()
})
test('等待中连接断开：立即报 browser_gone', async () => {
  const { conn, socks } = await fakeHost('drops', () => {})
  const p = within(conn.call('computer', {}, 'S'), 1500)
  await Bun.sleep(30)
  socks[0].destroy()
  const { e } = await p
  expect(e).toStartWith('browser_gone:')
  expect(e).toContain('may or may not have happened') // 已经发出去了，不能让代理当成没做
})
test('连接断开之后再发请求：立即报 browser_gone，不会一直等', async () => {
  const { conn, socks } = await fakeHost('dead', () => {})
  socks[0].destroy()
  await Bun.sleep(50)
  expect((await within(conn.call('batch_end', {}, 'S'), 1500)).e).toStartWith('browser_gone:')
})
test('等人点按钮、等任务结束的请求不带截止时刻', async () => {
  const seen: any[] = []
  const { conn } = await fakeHost('nolimit', (m, s) => { seen.push(m); s.write(`${JSON.stringify({ id: m.id, result: 1 })}\n`) })
  await conn.call('jev_task_guard', {}, 'S')
  expect('expiresAt' in seen[0]).toBe(false)
  conn.close()
})
