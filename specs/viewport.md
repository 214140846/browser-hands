# viewport 模块规格

让单个标签按指定宽高排版，用来测移动端。`innerWidth`、`matchMedia`、media query 和触摸检测都按模拟值算。真实窗口不变，后台标签也能用。做法是经扩展已有的调试器通道发 CDP `Emulation` 命令，不连调试端口，不另起浏览器。

## 1. 导出（恰好三个）

| 导出 | 参数 | 返回 |
|---|---|---|
| `emulateViewport` | `tabId, width, height`（CSS 像素，整数），`signal?` | `Promise<Measured>`，页面里的实测值 |
| `clearViewport` | `tabId` | `Promise<boolean>`：之前是否开着。永不因 CDP 失败而 reject |
| `withViewport` | `tabId, fn` | `fn` 的结果；`fn` 的错误原样透传 |

`Measured = { innerWidth, innerHeight, narrow, coarse, viewportMeta, blank }`：`narrow` 是 `matchMedia('(max-width: 768px)')`，`coarse` 是 `matchMedia('(pointer: coarse)')`，`viewportMeta` 是页面有没有 viewport 标签，`blank` 是否为 `about:blank`。

## 2. 依赖

`./debugger.js`（`attach`、`detachIfFree`、`isAttached`、`onDebuggerAttached`、`send`、`withDebugger`）、`./background-tab.js`（`wakeHidden`）、`./sessions.js`（`sessionClosedHooks`）、`chrome.tabs.getZoom / onZoomChange / onRemoved`。

## 3. 行为

| 情形 | 结果 |
|---|---|
| 开启 | 发 `Emulation.setDeviceMetricsOverride` 与 `Emulation.setTouchEmulationEnabled`，等页面实测宽度符合要求后才 resolve |
| 页面缩放为 z | 发出的宽高乘以 z 并向上取整，使 `innerWidth` 等于要求的宽度。z 小于 1 时允许 1/z 像素的取整误差。查 z 时浏览器没回话：以 `browser_timeout` 失败，不当成 100% |
| 首次实测不符 | 调一次 `wakeHidden`（隐藏标签不渲染就不重排），再每 100 毫秒读一次，共等 3 秒 |
| 3 秒后仍不符，或页面不回应 | 撤销模拟，断开调试器，reject `viewport_not_applied`；读到过尺寸时 message 含实测宽高 |
| 确认期间 `signal` 中止（弹窗、Stop） | 仍以原错误 reject，但保留模拟。下一次 `withViewport` 先确认尺寸再执行，确认不了就报 `viewport_lost`。否则调用方只看到弹窗错误，不知道尺寸已被撤销 |
| 挂不上调试器 | 撤销，原错误透传 |
| 开着时再开 | 换成新尺寸 |
| 标签导航 | 模拟保留。换到缩放比例不同的网站时按新比例重发 |
| 调试器断开（空闲 60 秒、用户点横幅上的取消） | Chrome 丢掉模拟，横幅消失。期望值保留 |
| `withViewport`，没开模拟 | 直接执行 `fn`，不碰调试器 |
| `withViewport`，开着 | 占用调试器；断开过就先重挂、恢复并等重排，再执行 `fn` |
| `withViewport`，恢复不了 | 撤销模拟，不执行 `fn`，reject `viewport_lost`。只报一次，之后的调用按没开处理 |
| `withViewport` 恢复时页面不回应但命令已成功 | 照常执行 `fn`（页面可能正弹着对话框，要让工具去处理）。下一次调用仍会再确认尺寸 |
| `clearViewport` | 清掉两项模拟；没有任务在用、也没被 hold 时立即断开调试器 |
| 标签关闭、会话关闭 | 忘掉该标签的模拟 |

## 4. 取舍

- `mobile: false`：`mobile: true` 会引入页面级缩放，没有 viewport 标签或内容溢出的页面上，截图坐标与点击坐标会对不上。代价是不复现「无 viewport 标签时按 980 像素排版」，由 `resize_window` 的返回文案提示。
- 不改 User-Agent：改了可能让登录态失效。按 User-Agent 分流的网站仍给桌面版。
- 不为模拟 hold 调试器：横幅的停留时间与普通点击、截图相同。代价是空闲 60 秒后页面会临时回到桌面布局，下次调用再恢复。
- 状态只在内存里：扩展重新加载后模拟即关闭。
