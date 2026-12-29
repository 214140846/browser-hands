// Chrome 规定 host 发给扩展的单条消息最多 1 MB。超了它会断开整条连接，同一浏览器里的所有会话都跟着断。
// 所以太大的请求只让它自己失败。server 发送前量一次；host 转发前再量一次，连着它的旧版 server 不会自己量。
export const MAX_MESSAGE_BYTES = 1048576

/** 太大时返回要回给调用方的错误，没超返回 undefined。text 是要发出去的整条消息 */
export function tooLarge(text: string) {
  const bytes = Buffer.byteLength(text)
  if (bytes <= MAX_MESSAGE_BYTES) return undefined
  return {
    code: 'message_too_large',
    message: `This request is ${bytes} bytes, and the browser accepts at most 1 MB (${MAX_MESSAGE_BYTES} bytes) in one message. It was not sent, so nothing was run.`,
    hint: 'Split the data over several calls. For a long script, add up to 300000 characters per javascript_tool call to a variable on window, then use it in a last call. For files, use file_upload, which splits them itself.',
  }
}
