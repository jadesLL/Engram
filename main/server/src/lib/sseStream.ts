/**
 * 解析 text/event-stream 字节流（event: x / data: {...} 帧）。
 * 单帧 JSON 解析失败忽略不中断整条流；回调异常向外抛——同步客户端依赖
 * apply 失败断流重连重放（sync-hardening 语义），转发路由侧回调需自带容错。
 * data 非 JSON 时以原始字符串回调。
 */
export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: any) => void,
  options: { onActivity?: () => void } = {}
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    options.onActivity?.();
    // 统一把 CRLF 归一成 LF，兼容反代（nginx/Lucky 等）改写换行符的场景
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const lines = frame.split('\n');
      let event = 'message';
      const dataParts: string[] = [];
      for (const line of lines) {
        if (line.startsWith('event:')) {
          event = line.slice(6).replace(/^ /, '') || 'message';
        } else if (line.startsWith('data:')) {
          dataParts.push(line.slice(5).replace(/^ /, ''));
        }
      }
      if (!dataParts.length) continue;
      const raw = dataParts.join('\n');
      let data: any = raw;
      try {
        data = JSON.parse(raw);
      } catch {
        /* 非 JSON 帧按原始字符串透传 */
      }
      onEvent(event, data);
    }
  }
}
