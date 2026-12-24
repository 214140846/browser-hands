# paths 模块规格

负责：native host 和 MCP server 共用的路径常量。包括 host 清单文件名、协议版本、unix socket 目录，以及各浏览器 native messaging host 清单所在的目录表。只有路径计算，不做任何 IO（`existsSync` 之类的判断在调用方做）。

## 1. 冻结的导出签名

| 导出 | 形态 | 参数 | 返回 |
|---|---|---|---|
| `HOST_NAME` | 常量 | 无 | `'com.thundermcp.host'` |
| `PROTOCOL_VERSION` | 常量 | 无 | `number` |
| `socketDir` | 同步函数 | 无 | `string` |
| `nativeHostDirs` | 常量 | 无 | `Record<string, string>`，按浏览器名给清单目录 |
| `borrowedHostDir` | 常量 | 无 | `Record<string, string>`，借用别家目录的浏览器 → 目录主人 |

## 2. socketDir

- 环境变量 `JEV_SOCKET_DIR` 优先；缺省 `<homedir>/.thundermcp/sock`。
- 不放 `/tmp`：系统或安全软件会清掉长期没访问的文件，host 还活着但 MCP 找不到。
- unix socket 路径上限约 104 字节，缺省路径足够短。

## 3. nativeHostDirs（按平台）

目录取浏览器实际读取的路径，与 install.sh 的默认值一致：

| 平台 | 浏览器 | 目录 |
|---|---|---|
| darwin | `chrome` | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts` |
| darwin | `chromium` | `~/Library/Application Support/Chromium/NativeMessagingHosts` |
| darwin | `chrome-for-testing` | `~/Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts` |
| darwin | `arc` | 同 `chrome`（Arc 编译时沿用 Chrome 的路径，native host 清单只认 Chrome 这个目录；ArcCore 里写死的是 Google/Chrome，1Password、Codex 的 Arc 支持也装在这里） |
| 非 darwin | `chrome` | `~/.config/google-chrome/NativeMessagingHosts` |
| 非 darwin | `chromium` | `~/.config/chromium/NativeMessagingHosts` |

非 darwin 平台没有 `arc` 和 `chrome-for-testing` 键：Linux 上 Arc 不存在，这两类浏览器也没有公认的缺省目录。调用方（`install.ts`）查不到键时必须报错并提示显式传 `--dir`，不能拿着 `undefined` 往下走。

## 4. borrowedHostDir

`{ arc: 'chrome' }`：卸载 Arc 时不删清单，因为那份文件 Chrome 也在用（见 install 模块）。
