# sessions 模块规格

负责：会话 ↔ 标签的归属。每个 MCP 会话有一个主标签和一组「本会话的标签」；工具只能操作本会话的标签。每个会话的建组 / 入组 / 改名排进它自己的串行队列；关标签另有一条全局队列。会话结束时关掉它的组，启动时清理遗留的孤儿组。

## 1. 两种模式

| 模式 | 何时 | 「本会话的标签」怎么认 |
|---|---|---|
| 组模式 | 浏览器有 `chrome.tabGroups`，且 `browserKind()` 不是 `'arc'` | 会话一个标签组，组里的标签都算 |
| 清单模式 | 没有 `chrome.tabGroups`，或 `browserKind()` 为 `'arc'`，或本会话在 Dia 上分组失败过（见下） | 会话自己记 `tabIds`，只有清单里还开着的标签算；**不调用任何 `chrome.tabGroups` / `chrome.tabs.group`** |

Arc 走清单模式的原因：Arc 有 `chrome.tabGroups`，但 `chrome.tabs.group()` 永不返回，组模式每次都要白等到超时。

Dia 默认走组模式，但有一种情况会让单个会话转成清单模式。Dia 的一个窗口能在几个 profile 之间切换，每个 profile 各有一份扩展。窗口正显示别的 profile 时，本 profile 的扩展能开标签、能操作标签，唯独 `chrome.tabs.group()` 会 reject（`Tab not found for session ID…`），重试也不行（2026-12 在 Dia 1.63 上实测）。规则：

| 情形（`chrome.tabs.group` reject 之后） | 结果 |
|---|---|
| `browserKind()` 为 `'dia'`，且要分组的标签还在 | 会话转成清单模式：`tabIds` = 会话原有的标签 + 这个标签，`groupId = -1`，调用照常成功。界面上的旧组不动，但撤销它的登记（第 7 节），免得被当成孤儿组关掉 |
| 标签已经不在 | 错误原样抛出 |
| 其他浏览器 | 错误原样抛出 |

一个会话一旦进入清单模式（有了 `tabIds`）就一直是清单模式。

组模式下 `chrome.tabs.group()` 10 秒没回：标签本身是好的，不让调用失败，这个会话改走清单模式（带上它已有的标签），并撤销旧组的登记，免得孤儿清理把它关掉。

### 浏览器不回话时

| 规则 | 原因 |
|---|---|
| 队列按会话分开 | 只有一条全局队列时，一个会话的分组调用卡住，所有会话都跟着卡住 |
| 关标签走全局队列 | 两个会话同时关同一个窗口里的标签时，都会以为对方的标签还在，结果把窗口关没了 |
| 每次浏览器接口都有上限（`limits.js` 的 `api`） | 见 `specs/limits.md` |
| 不碰 0×0 的空壳窗口：不在里面开标签，查组只问标签所在的那个窗口，不用 `tabGroups.get` 和不带窗口的 `tabGroups.query` | Dia 的窗口正显示别的 space 时，扩展会看到这种窗口。对它建组、查组不返回；要翻遍所有窗口的接口也跟着不返回 |
| 改组名最多等 1 秒；上一次还没返回时，30 秒内不再试 | 组名只是给人看的，不能拖慢每次调用 |
| 查标签没回话（`browser_timeout`）时，这次调用失败，会话的 `mainTabId`、`tabIds`、`groupId` 都不改；`admit` 报 `browser_timeout`，不报 `tab_outside_group`；`closeGroup` 失败，不说已关 0 个 | 没回话不等于标签已关。当成已关就会丢掉会话的标签，之后每次调用都失败 |
| `closeSession` 列不出标签时，照样结束会话。清单模式按记着的编号关；组模式不撤销登记 | 组模式留给下次启动的孤儿清理去关 |
| 网页弹出新标签时，查「谁打开的」没回话就再问一次 | 事件只来一次，当成不是本会话的就没人管它了 |
| 关标签前查不到窗口里还有没有别的标签时，也先开一个普通新标签页，放在后台（`active: false`） | 多一个空标签，好过把用户的窗口关没；也不能切走用户正看的标签 |
| 从存储读会话失败时，下次调用再读 | 不能一次失败就永远坏掉 |

## 2. 冻结的导出签名

| 导出 | 参数 | 返回 |
|---|---|---|
| `endCall` | `session` | `void` |
| `listTabs` | `session` | `Promise<Tab[]>`：本会话的标签 |
| `joinGroup` | `session, tabId: number` | `Promise<unknown>`：组模式入组；清单模式记进 `tabIds`。轮到它时会话已经结束：关掉这个标签，不建组 |
| `admit` | `session, tabId: number` | `Promise<void>`：不属于本会话时 reject，`code: 'tab_outside_group'` |
| `tracksTabIds` | `session` | `boolean`：是否清单模式 |
| `beginCall` | `sessionId: string, { lazy?: boolean, newWindow?: boolean }` | `Promise<session>`：保证主标签存在（组模式还保证组存在）；`lazy` 时例外见第 5 节，`newWindow` 见第 5.1 节 |
| `setTask` | `session, name: string, byAgent = true` | 见第 4 节「默认名」 |
| `reopen` | `session` | `Promise<number>`：会话标签已全关时，按首次调用的规则新开主标签（组模式同时建组），返回主标签 id |
| `closeGroup` | `sessionId: string` | `Promise<{ closedTabIds: number[], openTabIds?: number[] }>`：关掉会话的全部标签，会话保留（第 6 节） |
| `closeOwnTab` | `session, tabId: number, known?: Set<number>` | `Promise<boolean>`：关掉会话的一个标签，返回关掉没有（6.1）；浏览器直接退回请求时抛原错误 |
| `knownOpen` | 无 | `Set<number>`，同步：agent 此刻知道哪些标签没关掉（6.1） |
| `tellOpen` | `tabIds: number[]` | 无，同步：「没关掉」的结果已经回给 agent（6.1） |
| `closeSession` | `sessionId: string` | `Promise<{}>`：MCP 断开时调用，跑收尾钩子后关掉会话的全部标签（第 6 节） |
| `sweepOrphans` | 无 | `Promise<number>`：清理孤儿组，返回关掉的组数（第 7 节） |
| `resolveTabId`、`listSessions`、`sessionClosedHooks` | 不变 | 不变 |

## 3. 清单模式行为

| 情形 | 结果 |
|---|---|
| 新会话第一次 `beginCall` | 在最近聚焦的普通窗口开一个 `about:blank`（不激活）当主标签，`tabIds = [主标签]` |
| `joinGroup(s, t)` | `t` 追加进 `tabIds`（不重复） |
| `admit(s, t)`，`t` 在 `tabIds` 里且还开着 | 放行 |
| `admit(s, t)`，`t` 不在清单里（哪怕它也不在任何组里） | reject `tab_outside_group`，报错里列出可用 tabId |
| `listTabs` | 只返回 `tabIds` 里还开着的标签；**不能**按 `groupId: -1` 查（会把用户所有无组标签都算进来） |
| 会话里的标签打开了新标签（`openerTabId` 在 `tabIds` 里） | 新标签自动并入 |
| 清单里的标签被关 | 从 `tabIds` 划掉 |
| 主标签被关、清单里还有别的 | 改用清单里第一个还开着的 |
| 清单里全关了 | 按第 5 节：非 lazy 调用再开一个 `about:blank` 当主标签；lazy 调用保持为空 |

## 4. 标签组显示名（组模式的标题）

标题 = `<⌛|✅> <显示名>`，设了任务名则为 `<⌛|✅> <显示名> · <任务名>`。组里有拒绝关闭的标签时（6.1），前缀换成 `❗`。

| 项 | 规则 |
|---|---|
| 内部 key | `sessionId` 不变，形如 `<客户端>-<8位hex>@<目录名>`，随机部分不进标题 |
| 显示名 | 取 key 里 `-<8位hex>@` 之后的目录名；key 里没有这段（旧格式）就用整个 key |
| 重名 | 只在新会话创建时判断：已有存活会话显示名相同，后来的加 `·2`、`·3`…（取最小的空位）；会话关闭后名字释放。选这个而不是随机后缀，是因为短、可读、无需存额外状态 |
| 任务名 | `setTask(session, name)`，来自 `tabs_context_mcp` 的 `session_name`；空白合并、首尾去空、最长 40 字；空串清除；变更后立即刷新标题并存盘 |
| 用户手改组名 | 仍按原有逻辑改回 `titleOf` 的结果（含任务名） |
| 默认名 | `setTask(s, name, false)`，来自 `tabs_context_mcp` 的 `default_name`（server 给的 Claude Code 会话标题或会话短码，见 `specs/session-title.md`）。agent 用 `session_name` 设过任务名后（`taskByAgent` 为真，存盘），默认名一律忽略；没设过时默认名照常更新任务名，规则同上 |

清单模式没有标签组，显示名 / 任务名只记在会话里（状态小窗用 `name`）。

## 5. 空组规则：关掉最后一个标签后不补空白页

会话的标签全关了（agent 用 `tabs_close_mcp` 关掉最后一个、用户手动关、或 `tabs_close_group`），Chrome 会自动删掉空组。之后：

| 情形 | 结果 |
|---|---|
| 全新会话的第一次 `beginCall`（不论 `lazy`） | 照旧新开 `about:blank` 主标签并建组 |
| 会话有过标签、已全关，`beginCall(id, { lazy: true })` | 不新开标签：`mainTabId = -1`，组模式 `groupId = -1`，清单模式 `tabIds = []`，`emptied = true`（存盘）。`listTabs` 返回 `[]` |
| 同上，`beginCall(id)`（非 lazy） | 新开 `about:blank` 主标签并建新组，`emptied = false` |
| 组模式 `groupId < 0` 时 `listTabs` / `admit` | `listTabs` 返回 `[]`，不按 `groupId: -1` 查（那是用户所有无组标签）；`admit` 一律拒绝 `tab_outside_group` |

哪些调用是 lazy 由 dispatch 决定（`specs/dispatch.md` 4.2）：只看标签、不需要标签的调用（`tabs_context_mcp` 等）。这样 agent 关掉最后一个标签后，server 附标签块时发的 `tabs_context_mcp` 不会再补出空白页留住分组；会话仍存活，下一次需要标签的调用会新开一个组。

### 5.1 独立窗口（`newWindow`）

| 情形 | 结果 |
|---|---|
| 会话没有任何标签（全新，或已全关） | `chrome.windows.create({ url: 'about:blank', focused: false })`，用新窗口自带的标签当主标签，不再另开标签；记下 `ownWindowId`（存盘）。组模式照常在新窗口里建组 |
| 会话还有标签 | reject，`code: 'invalid_params'`，提示先 `tabs_close_group`；不开窗口 |

一个会话只有一个组，一个组只能在一个窗口里，所以不支持把已有标签的会话搬到新窗口。在 Dia 上，新窗口显示的就是本 profile，因此能正常用标签组，不受第 1 节那条限制影响。

## 6. 关组与会话结束

| 导出 | 时机 | 行为 |
|---|---|---|
| `closeSession(id)` | MCP 断开（host 发 `session_closed`） | 先用会话当前的标签 id 跑 `sessionClosedHooks`（此时标签还在），再在队列里重新列一次标签（排在前面的可能刚开出新标签），删掉会话、关掉它的全部标签（组模式：组里的标签，还没有组时是没进成组的主标签；清单模式：`tabIds` 里还开着的），撤销登记（第 7 节），存盘。有标签没关掉时见 6.1。会话不存在时返回 `{}`，什么都不做 |
| `closeGroup(id)` | agent 调 `tabs_close_group` | 在队列里关掉会话的全部标签，撤销登记，按第 5 节置为空会话（会话保留），存盘；返回 `{ closedTabIds }`。有标签没关掉时见 6.1。会话不存在时返回 `{ closedTabIds: [] }`。不跑 `sessionClosedHooks` |

关标签时保住窗口：某个窗口里的标签会被全部关掉时，先在该窗口开一个普通新标签页（`chrome.tabs.create({ windowId, active: true })`，不入组），再关。原因：窗口关掉在 Windows / Linux 上可能让整个浏览器退出。

例外：这个窗口是会话自己开的（`ownWindowId`），且还有别的普通窗口 → 直接 `chrome.windows.remove`，不补标签页。必须关窗口而不是只关标签：Dia 关掉窗口里最后一个标签后会自己补一个新标签页，窗口会留下来。用户在这个窗口里开了自己的标签时，只关会话的标签，窗口留着。

### 6.1 拒绝关闭的标签

页面有未保存的内容、又收到过真实输入时，关标签会弹「离开此页？」。这时 `chrome.tabs.remove` 一直不返回，标签也还在；`chrome.windows.remove` 会立刻返回成功，标签同样还在。所以不看接口的返回值：每个标签发完关闭请求后用 `chrome.tabs.get` 查，分三种：

| 查的结果 | 算什么 |
|---|---|
| 标签不存在（刚关掉，或本来就不在了） | 已关 |
| 标签还在 | 没关掉 |
| 浏览器没回话 | 没关掉：没回话不等于已关。请求已经发出去了，框可能正开着，所以和拒绝关闭同样对待；标签之后真关掉了，`onRemoved` 会划掉 |

再关一次会怎样，看那个弹框（Chromium 实测）：

| 弹框 | 再关一次 |
|---|---|
| 调试器挂着，`navigate.js` 已替页面拒绝离开（`specs/navigate.md` 第 5 节）；或用户点了「取消」 | 重新弹框，还是关不掉 |
| 一直没人应答 | `tabs.remove` 直接关掉标签，未保存的内容丢失，找不回来 |

所以关标签只走 `closeTab` 一个口子：**发请求之前**先把编号记进 `asked`（`storage.local` 的 `askedToClose`，值 = agent 知不知道它没关掉），标签消失才划掉。先记后发，请求还没返回时会话结束、扩展重新加载，也认得出已经问过。拦截写在 `closeTab` 里面：问过、又没有传 `again: true` 时，只看标签还在不在，不发请求。例外只有刚开出来就不要的空白标签和窗口（`limits.js` 的 `createTab` / `createWindow`、`tabs_create_mcp` 入组失败）。

| 规则 | 说明 |
|---|---|
| 一次收尾里每个标签只发一个请求 | `windows.remove` 之后不能再 `tabs.remove` 同一个标签。自己开的窗口里有多个标签时，先逐个关掉其他的，只剩最后一个时才整窗关，并等到它消失（最多 `API_LIMIT_MS`）；`windows.remove` 直接报错才改用 `tabs.remove`。问过的标签不能靠关窗口再关：框已经开着，`windows.remove` 对它不起作用 |
| 收尾跳过问过的 | 会话结束、孤儿清理、会话结束后才来入组的标签，以及 `tabs_close_group`：agent 收尾照常要关整组，不等于要丢掉内容。没问过的照常问一次 |
| agent 指名再关才问第二次 | 只有 `tabs_close_mcp`，而且「收到调用那一刻 agent 已经知道它没关掉」。`dispatch.js` 收到调用时就拍下 `knownOpen()`；「没关掉」的结果确实回给 agent 之后才 `tellOpen`，超时、被停止或连接断开的不算。否则不发，直接报还开着 |
| 同一标签的请求还在等 | 后来的调用共用那次的结果，不另发 |
| 浏览器直接退回请求（如用户正在拖标签，先重试 3 次） | 等于没问过，不记。`tabs_close_mcp` 透传原错误；会话结束时保留登记，下次启动的孤儿清理再关 |
| 主页面换掉了（主框架的 `Page.frameNavigated`） | 旧页面连同未保存的内容已不在，从 `asked` 划掉，之后照常关。页内跳转不触发这个事件 |
| 用户后来保存了，页面还是那一页 | 不划掉：扩展看不出内容保存了没有。会话结束时标签留给用户，多留一个标签好过丢内容。agent 指名再关时照关 |
| 启动时 | 划掉已经不存在的编号（浏览器重启后编号全换） |
| 从 0.2.9 之前的版本升级 | 旧版不记名单，留下的组里可能有正开着框的标签，一关就丢内容。`storage.local` 的 `askedSince` = 第一次有这份名单的时刻。还没有它时（`load()` 第一次读），把当时在组里的标签全记成问过；之后启动时，登记时间比它早的孤儿组也这样处理（升级时重启过浏览器，编号对不上）。结果都是留给用户，改标题、撤销登记。只影响升级时留着的组。不能只看登记时间：同名同色的新会话会把它刷新 |

留下的标签：

| 情形 | 结果 |
|---|---|
| `closeGroup`，有没关掉的 | 返回 `{ closedTabIds: 真关掉的, openTabIds: 没关掉的 }`。标签仍归本会话，主标签已关掉时，下次调用换成还在的第一个。之后照样能操作它们 |
| 还留着没关掉的标签时要 `newWindow` | 照旧报 `invalid_params`，报错写明可以改用 `tabs_create_mcp`，不让 agent 在 `tabs_close_group` 和 `new_window` 之间绕圈 |
| 会话结束 | 标签留给用户，由用户自己关。之后的会话碰不到它们 |
| 所在的组 | 撤销登记且不再登记，标题前缀换成 `❗`（第 4 节）。浏览器重启后编号对不上，孤儿清理靠这个认出不该关它：`❗` 不在第 7 节的前缀里。以界面上的标题为准去撤销登记，因为改名可能没成功过（Dia），会话也可能已改走清单模式。标签在空壳窗口里时查不了组，跳过 |

工具文案要让 agent 知道：内容可能对用户重要时，留着标签并告诉用户。0.2.9 之前的插件会在会话结束时关掉它们，server 改说另一套（`specs/mcp.md` 6.1）。`answer_dialog` 答不了这种框：`specs/dialogs.md` 不管 `beforeunload`，会报 `dialog_not_open`。

要主动丢弃：先用 `tabs_close_mcp` 再关一次；还开着，就用 `navigate` 加 `force: true` 离开那一页再关。顺序不能反：弹框在调试器断开时就已经开着的话，`navigate` 应答不了它，会一直等到超时。

## 7. 孤儿组清理

孤儿组 = 本工具建过、但已没有存活会话的组。来源：扩展重新加载（`storage.session` 清空）、浏览器重启（组被恢复但 id 变了）、host 异常退出（没发 `session_closed`）。

| 项 | 规则 |
|---|---|
| 登记表 | `chrome.storage.local` 的 `ownedGroups`：键 `<标签文字>|<颜色>`（标签文字 = 标题去掉 `⌛ ` / `✅ ` 前缀），值为最近使用时间。组模式每次 `syncGroup` 时登记（同一键 60 秒内不重复写），最多保留最近 100 条 |
| 撤销登记 | `closeSession` / `closeGroup` 关完标签之后，删掉该会话当前的键；组里有拒绝关闭的标签时也删，清理不该再碰它（6.1）；浏览器直接退回关闭请求的不删，留给下次清理；另一个存活会话的标签文字和颜色完全相同时保留 |
| 判定孤儿 | 组 id 不属于任何存活会话，且标题形如 `⌛ <文字>` 或 `✅ <文字>`，且 `<文字>|<颜色>` 在登记表里。三条都满足才算 |
| 处理 | 关掉孤儿组里的全部标签（同第 6 节保住窗口的规则），拒绝过关闭的和旧版留下的除外（6.1）；不跑 `sessionClosedHooks`。返回全部关掉的组数 |
| 时机 | 模块导入时（service worker 每次启动）跑一次 `sweepOrphans()`，排进关标签的队列。每个组关之前当场再确认它不属于存活会话 |
| Arc / 没有 `chrome.tabGroups` | 直接返回 0，不调用任何 `chrome.tabGroups` 接口 |

不用标题前缀正则单独判定：别的工具（如 Claude in Chrome）或用户自己的组也可能以 `⌛` / `✅` 开头。登记表只记本扩展自己建过的组，用户的组不会被碰。代价：浏览器重启后 Chrome 恢复组晚于 service worker 启动时，这次扫不到，下次 service worker 启动再清。
