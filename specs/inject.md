# inject 模块规格

负责：往页面注入脚本的统一入口。除了操作指示器（它自己有更短的上限）和点击拦截，扩展里所有等结果的 `chrome.scripting.executeScript` 都走这里。

解决三件事：注入可能永远不返回；标签被冻结时要能唤醒；放弃等待之后，迟到的脚本不能再改页面。

## 1. 冻结的导出签名

| 导出 | 参数 | 返回 |
|---|---|---|
| `inject` | `details`（同 `executeScript`，但 `args` 可以是函数），`ms = INJECT_TIMEOUT_MS`，`{ mayWake = true }` | `Promise<InjectionResult[]>` |
| `setWaker` | `(tabId: number, finish: () => Promise<T>) => Promise<T>` | `void` |
| `setDeadline` | `signal: AbortSignal, until: number` | `void`，记下这次调用的截止时刻 |
| `timeLeft` | `signal?: AbortSignal, ms = INJECT_TIMEOUT_MS` | `number`：`ms` 和「离这次调用的截止时刻还剩多久」中较小的，至少 1。没记过截止时刻就是 `ms` |

## 2. 行为

| 情形 | 结果 |
|---|---|
| `args` 是函数 | 以 `until` 调用一次，返回值作为注入参数。`until` = 放弃等待的时刻（毫秒时间戳） |
| 1.5 秒内有结果 | 原样返回，不唤醒 |
| 1.5 秒还没结果，`mayWake` 为真 | 交给登记的唤醒函数：它让页面醒来，并在页面醒着期间执行 `finish`（等剩余的时间）。**不重发**：已经排在页面里的那一份会自己跑完，重发就执行两次 |
| `mayWake: false` | 只等，不唤醒。唤醒要挂调试器，页面顶部会出现横幅；只为给提示的探测（`peekTools`）不许这样 |
| `ms` 内没有结果 | 以 `pageLoadingError(ms)` 失败（`code: 'page_loading'`） |
| 注入自身失败 | 原样透传；放弃等待之后才失败的，不产生未处理的拒绝 |

有副作用的页内函数（填表、点击、拖放、执行页面工具）必须收 `until` 并在开头检查：`Date.now() > until` 时什么都不做。冻结的标签解冻后，排队的脚本会全部执行，可能是几十分钟以后，那时代理早已收到失败并改用别的办法了。

会改页面的注入，`ms` 一律传 `timeLeft(signal)`：填表、传文件、传图、拖放 GIF、执行页面工具、页面内模拟的点击 / 滚动 / 输入。否则准备阶段用掉的时间没算进来：调用已经报 `call_timeout`，排队的脚本还没到自己的 `until`，页面醒来照样会填表。截止时刻跟着调用走，不能按标签记：超时的调用内部可能很久才真正结束，按标签记会连累同一标签之后的调用。

唤醒函数由 `background-tab.js` 在导入时登记，本模块不反过来依赖调试器和会话。没登记时等同 `finish()`。

## 3. 常量来由

- 1.5 秒：正常页面几十毫秒就回；太短会给只是有点慢的页面挂上调试器。

## 4. 测试

`test/unit/inject.test.ts`；迟到的脚本不改页面另见 `test/unit/frames.test.ts`；整次调用的截止时刻见 `test/unit/call-deadline.test.ts` 和 `test/unit/late-injection.test.ts`。
