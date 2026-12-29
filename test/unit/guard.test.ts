// guard 单测：执行动作前复查标签有没有换到别的网站；查不到时不能放行
import { expect, test } from 'bun:test'

let get: (id: number) => Promise<any> = async () => ({ url: 'https://a.test/' })
;(globalThis as any).chrome = { tabs: { get: (id: number) => get(id) } }
const { startGuard } = (await import('../../extension/guard.js')) as any
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => e.code)

test('还在同一个网站：放行；换了站：navigated_away', async () => {
  const g = await startGuard(1)
  expect(await code(g.check('click'))).toBe('ok')
  get = async () => ({ url: 'https://b.test/' })
  expect(await code(g.check('click'))).toBe('navigated_away')
})
test('复查时浏览器没回话：动作不许做，不能当成没换站', async () => {
  get = async () => ({ url: 'https://a.test/' })
  const g = await startGuard(1)
  get = () => new Promise(() => {})
  expect(await code(g.check('click'))).toBe('browser_timeout')
}, 12000)
