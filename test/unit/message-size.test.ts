// Chrome 规定 host 发给扩展的单条消息最多 1 MB，超了就断开整条连接，同一浏览器里的所有会话都跟着断。
// 所以太大的请求只能让它自己失败，不能发出去。
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { Conn } from '../../server/browsers'

const MB = 1048576
const work = mkdtempSync('/tmp/bh-size-')
afterAll(() => rmSync(work, { recursive: true, force: true }))
const dial = (p: string) => new Promise<Socket>((ok, fail) => { const s = connect(p); s.once('connect', () => ok(s)); s.once('error', fail) })
const settle = (p: Promise<any>) => Promise.race([p.then((v) => ({ v }), (e) => ({ e: e.message as string })), Bun.sleep(3000).then(() => ({ e: '没返回' }))]) as Promise<any>

describe('server 发送前', () => {
  const got: any[] = []
  let conn: Conn
  beforeAll(async () => {
    const path = join(work, 'a.sock')
    const s = createServer((c) => { let buf = ''; c.setEncoding('utf8'); c.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); got.push(m); c.write(JSON.stringify({ id: m.id, result: 'ok' }) + '\n') } }) })
    await new Promise<void>((r) => s.listen(path, r))
    conn = new Conn(await dial(path), path)
  })
  test.each([['英文', 'x'.repeat(MB)], ['汉字按字节算', '汉'.repeat(MB / 3 + 1)], ['转义之后才超', '"'.repeat(MB / 2 + 1)]])('太大（%s）：只有这次失败，什么都没发出去，连接还能用', async (_n, text) => {
    got.length = 0
    const r = await settle(conn.call('javascript_tool', { text }, 'S'))
    expect(r.e).toStartWith('message_too_large')
    expect(r.e).toContain('1 MB')
    expect(got).toEqual([])
    expect(await settle(conn.call('hello'))).toEqual({ v: 'ok' })
  })
  test('没超：照常发', async () => {
    expect(await settle(conn.call('javascript_tool', { text: 'x'.repeat(MB - 500) }, 'S'))).toEqual({ v: 'ok' })
  })
})

describe('host 转发前（旧版 server 不会自己量）', () => {
  const toChrome: { len: number; msg: any }[] = []
  let host: any
  let a: Socket, b: Socket
  const replies = new Map<Socket, any[]>()
  const open = async (p: string) => { const s = await dial(p); const list: any[] = []; replies.set(s, list); let buf = ''; s.setEncoding('utf8'); s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { list.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) } }); return s }
  const until = async (ok: () => unknown) => { const end = Date.now() + 5000; while (!ok()) { if (Date.now() > end) throw new Error('等待超时'); await Bun.sleep(10) } }
  beforeAll(async () => {
    const dir = join(work, 'h')
    host = Bun.spawn(['bun', join(resolve(import.meta.dir, '../..'), 'server/host.ts')], { env: { ...process.env, JEV_SOCKET_DIR: dir }, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
    void (async () => { let buf = Buffer.alloc(0); for await (const c of host.stdout) { buf = Buffer.concat([buf, c]); while (buf.length >= 4) { const len = buf.readUInt32LE(0); if (buf.length < 4 + len) break; toChrome.push({ len, msg: JSON.parse(buf.subarray(4, 4 + len).toString()) }); buf = buf.subarray(4 + len) } } })()
    const path = join(dir, `${host.pid}.sock`)
    await until(() => existsSync(path))
    a = await open(path); b = await open(path)
    await until(() => toChrome.length) // host_info
  }, 20000)
  afterAll(() => host.kill())
  test('太大：不发给浏览器，用原来的 id 回错；另一条连接照常', async () => {
    const n = toChrome.length
    a.write(JSON.stringify({ id: 71, sessionId: 'A', method: 'javascript_tool', params: { text: 'x'.repeat(MB) } }) + '\n')
    b.write(JSON.stringify({ id: 5, sessionId: 'B', method: 'hello', params: {} }) + '\n')
    await until(() => replies.get(a)!.length && toChrome.length > n)
    expect(replies.get(a)).toEqual([{ id: 71, error: { code: 'message_too_large', message: expect.stringContaining('1 MB'), hint: expect.any(String) } }])
    expect(toChrome.slice(n).map((x) => x.msg.method)).toEqual(['hello'])
  }, 20000)
  test('正好 1 MB：照常转发；多一个字节：不发', async () => {
    // host 会换成自己的 id，长度可能差几位：先发一条看它用到几号
    a.write(JSON.stringify({ id: 1, method: 'probe', params: {} }) + '\n')
    await until(() => toChrome.at(-1)!.msg.method === 'probe')
    const digits = (k: number) => String(toChrome.at(-1)!.msg.id + k).length
    for (const [k, over] of [[1, 0], [2, 1]] as const) {
      const base = Buffer.byteLength(JSON.stringify({ id: 0, method: 'm', params: { t: '' } })) - 1 + digits(k)
      const count = toChrome.length, said = replies.get(a)!.length
      a.write(JSON.stringify({ id: 100 + k, method: 'm', params: { t: 'y'.repeat(MB - base + over) } }) + '\n')
      await until(() => toChrome.length > count || replies.get(a)!.length > said)
      if (over) expect(replies.get(a)!.at(-1)).toMatchObject({ id: 102, error: { code: 'message_too_large' } })
      else expect(toChrome.at(-1)!.len).toBe(MB)
    }
  }, 20000)
})
