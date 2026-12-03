# browsers 模块规格（server 侧）

负责：MCP server 找到并连接在线浏览器，以及连不上时给出准确的诊断文字。扫描 `socketDir()` 下的 unix socket，逐个握手；不解析浏览器差异（那在扩展侧，见 `specs/browser.md`）。

## 1. 冻结的导出签名

| 导出 | 参数 | 返回 |
|---|---|---|
| `Conn` | `(sock: Socket, path: string)` | 连接封装；`call(method, params?, sessionId?)`、`close()`、`closed`、`onClose` |
| `openSocket` | `(path: string)` | `Promise<Browser \| null>`，`Browser = { conn, info: HelloInfo }` |
| `explainNoBrowser` | 无 | `Promise<string>`，所有需要浏览器的工具在没有在线浏览器时返回的说明文字 |

`HelloInfo`：`{ profileId, profileName, email?, platform?, extensionVersion, protocolVersion }`。

## 2. openSocket

| 情形 | 结果 |
|---|---|
| 连接失败（socket 文件死了） | 删掉该 socket 文件，返回 `null` |
| `hello` 5 秒内应答 | 返回 `{ conn, info }` |
| `hello` 超时或报错 | 关闭连接返回 `null`，**不删** socket 文件（插件没应答≠文件死了） |

## 3. explainNoBrowser（按顺序短路）

| # | 条件 | 返回文字的要点 |
|---|---|---|
| 1 | 所有 `nativeHostDirs` 里都找不到 `${HOST_NAME}.json`，且未设 `JEV_SOCKET_DIR` | manifest 未安装，跑 setup 后重启 Chrome |
| 2 | Chrome 没在运行 | 让用户打开 Chrome |
| 3 | host 在跑，socket 在 `/tmp/thundermcp-<user>`（旧版升级残留，不自愈） | 指出这是旧版 host，给 `pkill` 命令重启 |
| 4 | host 在跑，但 `socketDir()` 下没有 `.sock` | 提示 5 秒内会自愈，重试；持续则查 `JEV_SOCKET_DIR` 或重载扩展 |
| 5 | 其余 | Chrome 开着但没有 host 连上：扩展没装/被禁用，或 manifest 里的扩展 ID 不对 |

第 1、2 步在判断前就要跨平台成立：manifest 目录来自 `specs/paths.md` 的平台表；「Chrome 在运行」用 `pgrep -f` 匹配各平台的进程名——macOS 是 `.app` 包名（`Google Chrome`、`chrome-mac`、`Arc.app/...`），Linux 是可执行文件路径结尾的 `chrome` 或 `chromium`（如 `/opt/google/chrome/chrome`，不匹配 `chrome_crashpad_handler` 这类辅助进程）。

「host 在跑」匹配 `thundermcp.mjs host`、`thundermcp.mjs chrome-extension://…`（打包版）或 `server/host.ts`（源码版）。
