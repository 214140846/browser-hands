import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findTranscript, makeDefaultName, readTitle, shortCode } from '../../server/session-title'

const TEST_TMP = process.env.THUNDERMCP_TEST_TMP || '/tmp/thundermcp-test'
mkdirSync(TEST_TMP, { recursive: true })
const SID = '0d0da854-cd9a-425f-8f5e-9f955108bf74'
const line = (o: object) => JSON.stringify(o) + '\n'
const ai = (t: string) => line({ type: 'ai-title', aiTitle: t, sessionId: SID })
const custom = (t: string) => line({ type: 'custom-title', customTitle: t, sessionId: SID })
const msg = (n: number) => line({ type: 'user', message: { content: `m${n}` } })

// 造一个 Claude Code 配置目录：projects/<子目录>/<会话 id>.jsonl
function fakeConfig(body: string) {
  const dir = mkdtempSync(join(TEST_TMP, 'cc-'))
  mkdirSync(join(dir, 'projects', '-Users-x-other'), { recursive: true })
  mkdirSync(join(dir, 'projects', '-Users-x-proj'), { recursive: true })
  const file = join(dir, 'projects', '-Users-x-proj', `${SID}.jsonl`)
  writeFileSync(file, body)
  return { dir, file }
}

describe('readTitle', () => {
  test('取最后一条 ai-title', () => {
    const { file } = fakeConfig(msg(1) + ai('Old title') + msg(2) + ai('New title') + msg(3))
    expect(readTitle(file)).toBe('New title')
  })
  test('有 custom-title（用户改的名）时优先，不论先后', () => {
    const { file } = fakeConfig(custom('My name') + ai('Auto title') + msg(1))
    expect(readTitle(file)).toBe('My name')
  })
  test('没有标题行、文件不存在、坏行：返回空串，不抛错', () => {
    expect(readTitle(fakeConfig(msg(1) + '{"type":"ai-title", broken\n').file)).toBe('')
    expect(readTitle(join(TEST_TMP, 'no-such.jsonl'))).toBe('')
  })
  test('只读文件尾部 1 MB：更早的标题行读不到', () => {
    const { file } = fakeConfig(ai('Too early'))
    appendFileSync(file, msg(0).repeat(Math.ceil((1 << 20) / msg(0).length) + 10))
    expect(readTitle(file)).toBe('')
    appendFileSync(file, ai('Recent'))
    expect(readTitle(file)).toBe('Recent')
  })
})

describe('findTranscript', () => {
  test('在 projects 的任意子目录里找到 <会话 id>.jsonl；找不到返回 null', () => {
    const { dir, file } = fakeConfig(ai('x'))
    expect(findTranscript(dir, SID)).toBe(file)
    expect(findTranscript(dir, 'other-id')).toBeNull()
    expect(findTranscript(join(TEST_TMP, 'missing-config'), SID)).toBeNull()
  })
})

describe('shortCode', () => {
  test('优先 Claude Code 会话 id 前 8 位；否则会话 key 里的 8 位 hex；都没有为空', () => {
    expect(shortCode('claude-code-a1b2c3d4@proj', { CLAUDE_CODE_SESSION_ID: SID })).toBe('0d0da854')
    expect(shortCode('codex-a1b2c3d4@proj', {})).toBe('a1b2c3d4')
    expect(shortCode('legacy', {})).toBe('')
  })
})

describe('makeDefaultName', () => {
  test('拿到会话标题就用标题', () => {
    const { dir } = fakeConfig(ai('Fix login flow'))
    const name = makeDefaultName({ CLAUDE_CODE_SESSION_ID: SID, CLAUDE_CONFIG_DIR: dir })
    expect(name('claude-code-a1b2c3d4@proj')).toBe('Fix login flow')
  })
  test('不是 Claude Code（没有会话 id 环境变量）：用 #<会话 key 里的短码>', () => {
    expect(makeDefaultName({})('codex-a1b2c3d4@proj')).toBe('#a1b2c3d4')
  })
  test('Claude Code 但标题还没生成：先用 #<会话 id 前 8 位>；满 60 秒后重读，拿到标题就换上', () => {
    const { dir, file } = fakeConfig(msg(1))
    let now = 1000
    const name = makeDefaultName({ CLAUDE_CODE_SESSION_ID: SID, CLAUDE_CONFIG_DIR: dir }, () => now)
    expect(name('k')).toBe('#0d0da854')
    appendFileSync(file, ai('Later title'))
    now += 59999
    expect(name('k')).toBe('#0d0da854') // 不到 60 秒不重读
    now += 1
    expect(name('k')).toBe('Later title')
  })
  test('标题改了：重读后跟着变；之后标题行消失（如文件被截）也保留上次的标题', () => {
    const { dir, file } = fakeConfig(ai('First'))
    let now = 0
    const name = makeDefaultName({ CLAUDE_CODE_SESSION_ID: SID, CLAUDE_CONFIG_DIR: dir }, () => now)
    expect(name('k')).toBe('First')
    appendFileSync(file, custom('Renamed'))
    now += 60000
    expect(name('k')).toBe('Renamed')
    writeFileSync(file, msg(1))
    now += 60000
    expect(name('k')).toBe('Renamed')
  })
  test('会话 id 含路径字符时不去读文件，也不进短码', () => {
    const name = makeDefaultName({ CLAUDE_CODE_SESSION_ID: '../../etc/passwd', CLAUDE_CONFIG_DIR: TEST_TMP })
    expect(name('codex-a1b2c3d4@proj')).toBe('#a1b2c3d4')
  })
})
