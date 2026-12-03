// nativeHostDirs 按平台给出浏览器实际读取的 native host 清单目录（见 specs/paths.md）
import { describe, expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { nativeHostDirs } from '../../server/paths.ts'

describe('nativeHostDirs', () => {
  test('每个目录都是绝对路径，且以 NativeMessagingHosts 结尾', () => {
    for (const dir of Object.values(nativeHostDirs)) {
      expect(dir.startsWith('/')).toBe(true)
      expect(dir.endsWith('NativeMessagingHosts')).toBe(true)
    }
  })

  if (process.platform === 'darwin') {
    test('darwin 表', () => {
      expect(nativeHostDirs.chrome).toBe(join(homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts'))
      expect(nativeHostDirs.chromium).toBe(join(homedir(), 'Library/Application Support/Chromium/NativeMessagingHosts'))
      expect(nativeHostDirs['chrome-for-testing']).toBe(
        join(homedir(), 'Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts'),
      )
      // Arc 和 Chrome 共用一份清单
      expect(nativeHostDirs.arc).toBe(nativeHostDirs.chrome)
    })
  } else {
    test('linux 表（与 install.sh 的默认值一致）', () => {
      expect(nativeHostDirs.chrome).toBe(join(homedir(), '.config/google-chrome/NativeMessagingHosts'))
      expect(nativeHostDirs.chromium).toBe(join(homedir(), '.config/chromium/NativeMessagingHosts'))
      // Linux 上 Arc 不存在，其他浏览器没有公认的缺省目录
      expect(nativeHostDirs.arc).toBeUndefined()
      expect(nativeHostDirs['chrome-for-testing']).toBeUndefined()
    })
  }
})
