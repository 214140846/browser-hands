import { homedir, platform } from 'node:os'
import { join } from 'node:path'

export const HOST_NAME = 'com.thundermcp.host'
export const PROTOCOL_VERSION = 1

// host 和 MCP 靠这个目录里的 <pid>.sock 对上。不放 /tmp：系统或安全软件会清掉长期没访问的文件，host 还活着但 MCP 找不到。
// unix socket 路径上限约 104 字节，~/.thundermcp/sock/<pid>.sock 足够短。
export function socketDir() {
  return process.env.JEV_SOCKET_DIR || join(homedir(), '.thundermcp', 'sock')
}

// host 清单目录按平台给出浏览器实际读取的路径（与 install.sh 的默认值保持一致）。
// Linux 上 Arc 不存在；chrome-for-testing 和其他浏览器没有公认的缺省目录，
// 用 setup 时显式传 --dir（install.sh 也是这么做的）。
const macBase = join(homedir(), 'Library/Application Support')
const linuxBase = join(homedir(), '.config')

export const nativeHostDirs: Record<string, string> =
  platform() === 'darwin'
    ? {
        chrome: join(macBase, 'Google/Chrome/NativeMessagingHosts'),
        chromium: join(macBase, 'Chromium/NativeMessagingHosts'),
        'chrome-for-testing': join(macBase, 'Google/Chrome for Testing/NativeMessagingHosts'),
        // Arc 不读自己的 Arc/User Data 目录：它编译时沿用了 Chrome 的路径，native host 清单只认 Chrome 这个目录
        // （ArcCore 里写死的是 Google/Chrome；1Password、Codex 的 Arc 支持也装在这里）。和 chrome 共用一份清单。
        arc: join(macBase, 'Google/Chrome/NativeMessagingHosts'),
      }
    : {
        chrome: join(linuxBase, 'google-chrome/NativeMessagingHosts'),
        chromium: join(linuxBase, 'chromium/NativeMessagingHosts'),
      }

// 借用别家目录的浏览器 → 目录的主人。卸载它时不删清单：那份文件主人也在用，删了主人会断连。
export const borrowedHostDir: Record<string, string> = { arc: 'chrome' }
