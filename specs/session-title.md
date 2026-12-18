# session-title 模块规格（server 端）

负责：给标签组算一个默认任务名，agent 没传 `session_name` 时用。目标是让用户一眼分清哪个组属于哪个会话。

## 1. 能拿到什么（调研结论）

| 来源 | 有没有会话标题 | 说明 |
|---|---|---|
| MCP 初始化握手 `clientInfo` | 没有 | 只有客户端名和版本，如 `claude-code` / `2.1.x` |
| MCP `roots` | 没有 | 只有工作目录，和 `process.cwd()` 重复 |
| MCP 协议里的会话 ID | 没有可用的 | stdio 传输没有会话 ID |
| 环境变量 `CLAUDE_CODE_SESSION_ID` | 间接有 | Claude Code 拉起 MCP 进程时带上它（实测）。别的客户端（Codex、Antigravity 等）没有 |
| `<配置目录>/projects/<子目录>/<会话 id>.jsonl` | 有 | Claude Code 的会话记录文件。`{"type":"ai-title","aiTitle":…}` 是自动标题（首轮对话之后才生成），`{"type":"custom-title","customTitle":…}` 是用户改的名。两类行大约每 20 行重写一次。配置目录 = `CLAUDE_CONFIG_DIR`，没设为 `~/.claude` |

结论：只有 Claude Code 能拿到标题，而且要读它的内部文件。这个格式没有公开承诺，随时可能变。读不到时退回会话短码，不报错。

## 2. 导出

| 导出 | 参数 | 返回 |
|---|---|---|
| `makeDefaultName` | `env = process.env, now = Date.now` | `(sessionKey: string) => string`：取默认名的函数 |
| `readTitle` | `file: string` | `string`：文件尾部的标题；没有为空串 |
| `findTranscript` | `configDir: string, sessionId: string` | `string \| null`：会话记录文件路径 |
| `shortCode` | `sessionKey: string, env` | `string`：会话短码；没有为空串 |

## 3. 行为

| 情形 | 结果 |
|---|---|
| `readTitle` | 只读文件最后 1 MB（1048576 字节）。其中有 `custom-title` 行时取最后一条的 `customTitle`；否则取最后一条 `ai-title` 的 `aiTitle`；去首尾空白。解析不了的行（尾部第一行可能是半行）跳过。文件不存在或读失败返回空串 |
| `findTranscript` | 在 `<configDir>/projects/` 的每个子目录里找 `<sessionId>.jsonl`，返回第一个存在的。不自己拼子目录名（命名规则属于 Claude Code 内部）。目录不存在返回 `null` |
| `shortCode` | `CLAUDE_CODE_SESSION_ID` 合法（只含字母、数字、`_`、`-`）时取前 8 位（与 `claude --resume` 列出的 id 一致）；否则取会话 key 里 `-<8位hex>@` 的 8 位 hex；都没有为空串 |
| 取默认名 | 有合法的 `CLAUDE_CODE_SESSION_ID` 时，距上次读文件满 60 秒（首次一定读）就重新读：先找文件（找到后记住路径），再 `readTitle`。读到非空标题就换上；读到空串保留上次的标题。有标题返回标题，否则返回 `#<短码>`；短码也没有返回空串 |
| `CLAUDE_CODE_SESSION_ID` 含其他字符 | 当作没有：不读文件，不进短码 |

常量来由：1 MB 远大于两次标题行之间的间隔（实测约 20 行）；60 秒是「标题改名后多久跟上」和「每次调用读 1 MB」之间的折中。都是项目自定。

## 4. 已知限制

- 依赖 Claude Code 的内部文件格式，格式变了就退回短码。
- MCP 进程的环境变量在启动时固定。在 Claude Code 里 `/clear` 或换会话后，MCP 进程不重启的话，读到的可能还是旧会话的标题。
- 标题由 server 作为 `default_name` 发给插件，插件只在 agent 没用 `session_name` 设过任务名时采用（`specs/sessions.md` 第 4 节）。旧版插件不认 `default_name`，组名保持原样。
