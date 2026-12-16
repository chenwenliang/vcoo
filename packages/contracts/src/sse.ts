/** 用带 Authorization 的 fetch 读取推送，不把令牌放在地址里（需求 10.3）。说明书：docs/reference/events.md（改这里时同步更新）。 */

export interface SseMessage {
  id?: string;
  event: string;
  data: string;
  retry?: number;
}

export class SseParser {
  private buf = '';
  private decoder = new TextDecoder('utf-8');
  private id?: string;
  private event = '';
  private data: string[] = [];
  private retry?: number;

  constructor(private onMessage: (m: SseMessage) => void) {}

  push(chunk: Uint8Array): void {
    this.feed(this.decoder.decode(chunk, { stream: true }));
  }

  end(): void {
    this.feed(this.decoder.decode());
  }

  private feed(text: string): void {
    this.buf += text;
    let idx: number;
    while ((idx = this.buf.search(/\r\n|\r|\n/)) >= 0) {
      const line = this.buf.slice(0, idx);
      const sepLen = this.buf[idx] === '\r' && this.buf[idx + 1] === '\n' ? 2 : 1;
      // 末尾单独的 \r 可能是被切断的 \r\n，等下一块再判断
      if (this.buf[idx] === '\r' && idx + 1 === this.buf.length) break;
      this.buf = this.buf.slice(idx + sepLen);
      this.line(line);
    }
  }

  private line(line: string): void {
    if (line === '') {
      if (this.data.length) this.onMessage({ id: this.id, event: this.event || 'message', data: this.data.join('\n'), retry: this.retry });
      this.event = '';
      this.data = [];
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
    else if (field === 'event') this.event = value;
    else if (field === 'id' && !value.includes('\0')) this.id = value;
    else if (field === 'retry' && /^\d+$/.test(value)) this.retry = Number(value);
  }
}

export interface StreamOptions {
  url: string;
  headers?: Record<string, string>;
  lastEventId?: number;
  signal?: AbortSignal;
  onMessage: (m: SseMessage) => void;
  fetchImpl?: typeof fetch;
}

/**
 * 服务器心跳 15 秒（services/backend/vco/config.py sse_heartbeat_s）的 2 倍（PLAN-015-v1-C5，Q3 选 B）：
 * 电脑睡眠唤醒、换网络后连接可能“半断”，两边都没发现，不设上限就会一直等下去、再也收不到新字幕
 */
export const SSE_IDLE_MS = 30_000;

export async function readEventStream(o: StreamOptions): Promise<number> {
  const headers: Record<string, string> = { accept: 'text/event-stream', ...o.headers };
  if (o.lastEventId !== undefined) headers['last-event-id'] = String(o.lastEventId);
  const idle = new AbortController();
  let timer = setTimeout(() => idle.abort(), SSE_IDLE_MS);
  const quiet = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), SSE_IDLE_MS);
  };
  const signal = o.signal ? AbortSignal.any([o.signal, idle.signal]) : idle.signal;
  try {
    const res = await (o.fetchImpl ?? fetch)(o.url, { headers, signal, credentials: o.headers?.authorization ? 'omit' : 'same-origin' });
    if (!res.ok || !res.body) return res.status;
    quiet();
    const parser = new SseParser(o.onMessage);
    const reader = res.body.getReader();
    // 没动静时主动放弃读取：关掉连接（不留半断的连接），正在等的那次读取随之结束
    const giveUp = () => void reader.cancel().catch(() => undefined);
    idle.signal.addEventListener('abort', giveUp);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (idle.signal.aborted) throw new DOMException('推送没有动静', 'TimeoutError');
        if (done) break;
        quiet();
        parser.push(value);
      }
    } finally {
      idle.signal.removeEventListener('abort', giveUp);
    }
    parser.end();
    return res.status;
  } finally {
    clearTimeout(timer);
  }
}

export function backoffMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));
}
