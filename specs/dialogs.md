# dialogs 模块规格

负责网页弹窗（`alert` / `confirm` / `prompt`）：记下每个标签正开着的弹窗；弹窗一出现就让进行中的调用停下并带回弹窗文字；由代理用单独一次调用应答。

三条不变量：

1. **本模块绝不自己应答弹窗**。只有 `answerDialog` 会发 `Page.handleJavaScriptDialog`，且 `accept` 没有缺省值。来由：点「确定」可能删除数据、付款、发送，无法撤销。
2. **没读过文字就答不了**。每个弹窗有一个随机编号，只随弹窗文字一起给出。编号对不上此刻开着的弹窗时，什么都不应答。
3. **不等超时**。弹窗会冻结页面，动作要等到自己的超时才失败；本模块在弹窗出现后约 0.1 秒内返回。

离开页面的确认框（`beforeunload`）不归本模块，见 `specs/navigate.md`；这里收到时忽略。

## 1. 导出

| 导出 | 签名 |
|---|---|
| `openDialogText` | `(tabId: number) => string \| undefined`，同步 |
| `stopOnDialog` | `(tabId: number, run: () => Promise<T>, opts: { abort: () => void, attach?: boolean }) => Promise<T>` |
| `answerDialog` | `(tabId: number, params: { dialogId, accept, promptText? }) => Promise<{ output: string }>` |

只有这三个导出。

## 2. 依赖与导入时的副作用

- `./debugger.js`：`onDebuggerEvent`、`send`、`withDebugger`。`./redact.js`：`redactUrl`。`./sessions.js`：`sessionClosedHooks`。
- 导入时订阅 CDP 事件，并在 `chrome.debugger.onDetach`、`chrome.tabs.onRemoved`、`sessionClosedHooks` 上各登记一个回调。

## 3. 弹窗的记账

| 事件 | 结果 |
|---|---|
| `Page.javascriptDialogOpening`，类型不是 `beforeunload` | 该标签有弹窗开着；编号重新随机生成。旧弹窗没收到关闭事件时，以新的为准 |
| `Page.javascriptDialogClosed` | 不再开着；记下结果是 `accepted` 还是 `dismissed` |
| 调试器断开、标签关闭、会话关闭 | 不再算开着（已经无法应答，不能一直拦着后面的调用） |

弹窗开着期间一直占住调试器（`withDebugger`），否则空闲 60 秒断开后弹窗还在屏幕上，却再也答不了。

**弹窗说明**（`openDialogText` 的返回值，也出现在下面各错误里）含：类型、`dialogId`、页面写的文字、来源网址（经 `redactUrl`）；`prompt` 另含默认值。文字用 JSON 引号包住，并注明是页面写的，免得代理把它当成指令。超过 2000 字符时截断并写明总长。

## 4. `stopOnDialog`

| 情形 | 结果 |
|---|---|
| 没有弹窗 | `run` 的结果或错误原样透传，不调用 `abort` |
| 调用前就有弹窗开着 | reject `dialog_blocking`，`run` 没有执行 |
| 执行中出现弹窗 | 同步调用 `abort`，不再等 `run`，约 100 毫秒后 reject `dialog_opened`。说明这次调用可能只生效了一部分，弹窗处理完后先读页面，再决定要不要重做 |
| 弹窗出现后，`run` 随即成功或失败 | 同上：仍然报弹窗，不能让它被普通结果盖住 |
| 弹窗在这 100 毫秒内被关掉（用户或浏览器关的） | reject `dialog_closed`，带文字和结果，说明不是代理应答的 |
| 第一个被关掉、又开了第二个 | reject `dialog_opened`，两个的文字都在，编号是第二个的 |
| `attach: true` | `run` 执行期间占住调试器，否则收不到弹窗事件 |

## 5. `answerDialog`

按行序判断；除最后两行外，**一律不发任何应答**。

| 情形 | 结果 |
|---|---|
| `dialogId` 缺失或不是字符串；`accept` 不是布尔值 | `invalid_params` |
| 没有弹窗开着 | `dialog_not_open`；编号正是刚关掉的那个时，说明它的结果 |
| 编号不是此刻开着的弹窗 | `dialog_changed`，带此刻弹窗的说明 |
| 另一次调用正在应答同一个弹窗 | `dialog_not_open` |
| 给了 `promptText`，但不是「确定一个 `prompt`」 | `invalid_params` |
| Chrome 回答没有弹窗 | `dialog_not_open`，不再算开着 |
| 其他发送失败 | 原样透传；弹窗仍算开着，可以再答 |
| 成功 | 发送 `{ accept }`；确定 `prompt` 时另带 `promptText`，没给就用弹窗的默认值（与用户直接点「确定」相同） |

成功后等最多 300 毫秒，看页面有没有接着弹下一个。有就在结果里带上它的说明，不替代理应答。

## 6. 已知限制

- 弹窗出现时调试器没挂着（例如用户自己点出来的），本模块不知道它，读不到也答不了。此时动作按各自的超时失败，要用户手动关掉弹窗。`read_page`、`get_page_text`、`webmcp_list` 不为此挂调试器：它们只读，不值得让浏览器显示调试提示条。
- 后台标签里的弹窗可能被浏览器自己关掉或压下，这时只能报 `dialog_closed`。插件不会自动把标签切到前台。
- 以上行为由单测用替身验证，没有在真实浏览器里验证过。跨站 iframe 里的弹窗也没有验证。
