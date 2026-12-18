// 标签组的默认任务名（agent 没传 session_name 时用）。
// MCP 协议本身不带会话标题：clientInfo 只有客户端名和版本，roots 只有目录。
// Claude Code 拉起 MCP 进程时会带上 CLAUDE_CODE_SESSION_ID，标题写在它的会话记录文件里
// （`<配置目录>/projects/<任意子目录>/<会话 id>.jsonl` 的 custom-title / ai-title 行）。
// 这是 Claude Code 的内部文件格式，读不到就退回会话短码，不报错。
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TAIL_BYTES = 1 << 20 // 标题行大约每 20 行重写一次，读最后 1 MB 足够
const RECHECK_MS = 60000 // 标题会变（首轮之后才生成、用户可改名），最多每分钟重读一次

// 文件尾部里最后一条用户改的标题（custom-title）；没有就取最后一条自动标题（ai-title）
export function readTitle(file: string): string {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const len = Math.min(size, TAIL_BYTES)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    let custom = ''
    let ai = ''
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('-title"')) continue
      try {
        const o = JSON.parse(line)
        if (o?.type === 'custom-title' && typeof o.customTitle === 'string' && o.customTitle.trim()) custom = o.customTitle
        if (o?.type === 'ai-title' && typeof o.aiTitle === 'string' && o.aiTitle.trim()) ai = o.aiTitle
      } catch {} // 尾部第一行可能是半行
    }
    return (custom || ai).trim()
  } catch {
    return ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// 在 `<配置目录>/projects/*/` 下找 `<会话 id>.jsonl`；不自己拼子目录名（规则是 Claude Code 内部的）
export function findTranscript(configDir: string, sessionId: string): string | null {
  const projects = join(configDir, 'projects')
  try {
    for (const d of readdirSync(projects)) {
      const f = join(projects, d, `${sessionId}.jsonl`)
      if (existsSync(f)) return f
    }
  } catch {}
  return null
}

// 会话短码：Claude Code 会话 id 的前 8 位（和 `claude --resume` 里看到的一致）；没有就用会话 key 里的 8 位 hex
const SID_RE = /^[\w-]+$/ // 会话 id 要拼进文件名，只认字母数字、下划线、连字符
const claudeSid = (env: NodeJS.ProcessEnv) => (SID_RE.test(env.CLAUDE_CODE_SESSION_ID ?? '') ? env.CLAUDE_CODE_SESSION_ID! : '')
export const shortCode = (sessionKey: string, env: NodeJS.ProcessEnv) =>
  claudeSid(env).slice(0, 8) || /-([0-9a-f]{8})@/.exec(sessionKey)?.[1] || ''

// 返回一个取默认名的函数：先取 Claude Code 会话标题，拿不到就用 `#<会话短码>`
export function makeDefaultName(env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now) {
  let file: string | null = null
  let title = ''
  let checkedAt = -Infinity
  return (sessionKey: string): string => {
    const sid = claudeSid(env)
    if (sid && now() - checkedAt >= RECHECK_MS) {
      checkedAt = now()
      file ??= findTranscript(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), sid)
      if (file) title = readTitle(file) || title
    }
    if (title) return title
    const code = shortCode(sessionKey, env)
    return code ? `#${code}` : ''
  }
}
