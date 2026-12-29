# limits 模块规格

负责：给每一次等待定上限，并在超时的时候说清卡在哪一步。

为什么需要：浏览器接口可能永远不回话，而且不报错。已经实测到的有：

| 情形 | 表现 |
|---|---|
| 后台标签被浏览器冻结（Page Lifecycle 的 frozen） | `chrome.scripting.executeScript` 和 CDP `Input.dispatchMouseEvent` 不返回；用户哪天切回这个标签才一起跑完 |
| 页面一直加载不完 | `executeScript` 默认等到 `document_idle`，也就一直不返回 |
| 窗口是 0×0 的空壳（Dia 的窗口正显示别的 space） | 对它的分组、查组接口不返回 |
| 扩展后台没了、native host 断开 | 往断开的连接里写不报错，也等不到回复 |

所以规矩是：**没有上限的等待都是缺陷**。上限分三层，里层比外层短，由最靠近问题的一层报错：

单次浏览器接口（`limited` / `api`，10 秒） < 整次调用（`callLimitMs`，dispatch 执行） < server 等插件（再加 `SERVER_GRACE_MS`）

server 也导入本文件，两边用同一张表。导入时不碰 `chrome`。

## 1. 冻结的导出签名

| 导出 | 形态 | 说明 |
|---|---|---|
| `API_LIMIT_MS` | `10000` | 单次浏览器接口的默认上限。机器满载时查一次标签实测会超过 5 秒 |
| `SERVER_GRACE_MS` | `5000` | server 比插件多等的时间 |
| `callLimitMs` | `(method: string, params?: object) => number` | 一次调用最多做多久（毫秒），`Infinity` = 不限 |
| `limited` | `<T>(label: string, run: () => T \| Promise<T>, ms = API_LIMIT_MS) => Promise<T>` | 等一次浏览器接口 |
| `api` | 代理对象 | `api.tabs.get(id)` 等于带上限的 `chrome.tabs.get(id)` |
| `getTab` | `(id: number) => Promise<Tab \| null>` | 读标签：不存在返回 `null`，没回话抛 `browser_timeout` |
| `createTab` | `(props) => Promise<Tab>` | 开标签；迟到开出来的立刻关掉 |
| `createWindow` | `(props) => Promise<Window>` | 开窗口；迟到开出来的立刻关掉 |
| `makeTrail` | `() => Trail` | 记下一次调用走到哪了 |

## 2. `callLimitMs`

| 方法 | 上限 |
|---|---|
| `jev_task_guard`（等到任务结束）、`connect_request`（等用户点按钮） | `Infinity` |
| 只动标签和分组、不碰页面的方法：`hello`、`connect_cancel`、`tabs_context_mcp`、`tabs_create_mcp`、`tabs_close_mcp`、`tabs_close_group`、`batch_begin`、`batch_end`、`upload_stash`、`jev_task_release`、`session_closed` | 30 秒：装得下连着两次没回话的接口（空壳窗口、标签分组） |
| `javascript_tool`、`webmcp_call`、`navigate` | 50 秒：前者的脚本自己有 40 + 5 秒上限；`navigate` 自己最多等 32 秒加载，挂调试器还可能要 10 秒 |
| `gif_creator` 的 `export` | 170 秒：合成 120 秒 + 下载 30 秒，再留余量 |
| 其余 | 45 秒 |

`computer` 里本来就要花时间的动作，加上它自己的时长：

| 动作 | 加多少 |
|---|---|
| `wait` | `duration` 秒（最多加 60 秒；不是正数时不加） |
| `type` | 每个字符 30 毫秒，最多加 10 分钟 |
| `key` | 每次按键 30 毫秒（按键数 × `repeat`），最多加 10 分钟 |

常规调用加上 `SERVER_GRACE_MS` 仍小于 60 秒：多数 MCP 客户端默认等 60 秒，要赶在它前面给出有用的报错。

## 3. `limited` 与 `api`

- `run` 按时成功 → 同一个值；按时失败或同步抛错 → 以同一个错误失败。
- 到时没回 → `code: 'browser_timeout'`，message 含 `label` 和毫秒数。计时器一定清掉。
- `api.<命名空间>.<方法>(...参数)` 转给 `chrome` 的同名方法，参数、结果、错误不变，`label` 为 `chrome.<命名空间>.<方法>`。调用时才读全局 `chrome`。

### 「没回话」不等于「不存在」

`browser_timeout` 只说明这次没问到，不能推出标签已关、组是空的、没有换站。凡是拿查询结果做判断的地方：

- 用 `getTab`，不写 `api.tabs.get(id).catch(() => null)`。否则机器一忙，会话就丢掉自己的标签，之后每次调用都报 `tab_outside_group`。
- 安全检查查不到就失败，不放行：换站守卫（`guard.js`）复查超时时，动作不执行。
- 不知道时选无害的一边：查不到前后台就按后台唤醒，查不到缩放就失败，查不到窗口里还有什么就先留一个空标签。
- 只影响外观的（改组名）才可以忽略。
- 放弃等待之后浏览器才照办的，要收尾：标签关掉，调试器断开。

`createTab` 放弃等待之后，浏览器仍可能把标签开出来。这时没有会话认领它，所以立刻关掉。

## 4. `makeTrail`

| 成员 | 说明 |
|---|---|
| `at(label)` | 开始新的一步；前一步算做完 |
| `input` | 只有会发鼠标 / 键盘输入的动作才设：`'none'` 还没发、`'sending'` 正在发、`'sent'` 发完了 |
| `over` | 整次调用已超时；之后不得再开始新的动作 |
| `abort` | 中止正在做的动作，由 dispatch 填入 |
| `text()` | 英文说明：做完了哪几步（`Finished: …`）、卡在哪一步（`Stuck at: …`）、输入发没发出去。什么都没记时为空串 |

输入发没发出去必须说：没发出，代理可以放心重做；已发出或正在发，代理要先读页面，否则会点两次。

## 5. 测试

`test/unit/limits.test.ts`。
