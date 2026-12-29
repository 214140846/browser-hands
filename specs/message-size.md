# message-size — 发给浏览器的单条消息不能超过 1 MB

`server/message-size.ts`。Chrome 规定 host 发给扩展的单条消息最多 1 MB（1048576 字节）。超了它会断开整条连接：同一浏览器里所有会话正在等的调用都会失败，几秒后才重连。所以太大的请求只让它自己失败。

| 导出 | 签名 | 说明 |
|---|---|---|
| `MAX_MESSAGE_BYTES` | `1048576` | Chrome 的上限 |
| `tooLarge` | `(text: string) => { code: 'message_too_large', message: string, hint: string } \| undefined` | `text` 是要发出去的整条 JSON。按 UTF-8 字节算；正好 1048576 字节不算超 |

量两次：

| 在哪里 | 太大时 |
|---|---|
| server：`Conn.call` 写出之前 | 以 `message_too_large` reject，什么都不写，连接照常可用 |
| host：转发给浏览器之前 | 不转发，用请求原来的 `id` 回 `{ id, error }`。别的连接不受影响 |

host 也要量：连接是所有会话共用的，旧版 server 不会自己量。

`message` 写明实际字节数、上限（含 `1 MB`）和「没有发出、什么都没执行」；`hint` 说明怎么拆开发。其余措辞不约束。
