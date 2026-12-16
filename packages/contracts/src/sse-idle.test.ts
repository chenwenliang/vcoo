// C5（PLAN-015-v1-C5 第二节第 3 条，Q3 选 B）：推送 30 秒没有任何动静（连心跳都没有）就放弃这次连接，由调用方带着上次的位置重连。
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sse from './sse';
import { readEventStream } from './sse';

const enc = new TextEncoder();

/** 一条只在测试里手动推数据的推送：push 送一块，cancelled 记下是否被读的一方放弃 */
function stream() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const st = { cancelled: false, push: (t: string) => ctrl.enqueue(enc.encode(t)), fail: (e: unknown) => ctrl.error(e) };
  const body = new ReadableStream<Uint8Array>({
    start: (c) => void (ctrl = c),
    cancel: () => void (st.cancelled = true),
  });
  return { st, body };
}

/** 记下 readEventStream 有没有结束（成功返回或抛错都算） */
function track(p: Promise<number>) {
  const r = { settled: false, error: null as unknown };
  p.then(
    () => (r.settled = true),
    (e) => ((r.settled = true), (r.error = e)),
  );
  return r;
}

describe('推送没有动静就断开（C5 T3）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('连上后一点数据都没有（半断）：30 秒后放弃这次连接', async () => {
    const { st, body } = stream();
    const r = track(readEventStream({ url: 'http://x/events', onMessage: () => undefined, fetchImpl: async () => new Response(body) }));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(r.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(r.settled).toBe(true);
    expect(st.cancelled).toBe(true); // 连接真的关掉了，不留着半断的连接
  });

  it('只有心跳没有字幕：一直不断；心跳停了 30 秒才断', async () => {
    const { st, body } = stream();
    const r = track(readEventStream({ url: 'http://x/events', onMessage: () => undefined, fetchImpl: async () => new Response(body) }));
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      st.push(': ping\n\n');
    }
    expect(r.settled).toBe(false); // 2 分钟只有心跳
    await vi.advanceTimersByTimeAsync(29_000);
    expect(r.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(r.settled).toBe(true);
  });

  it('有字幕时照常收到；收到数据就重新计时', async () => {
    const { st, body } = stream();
    const got: string[] = [];
    const r = track(readEventStream({ url: 'http://x/events', onMessage: (m) => got.push(m.data), fetchImpl: async () => new Response(body) }));
    await vi.advanceTimersByTimeAsync(25_000);
    st.push('id: 3\nevent: cue.finalized\ndata: {"a":1}\n\n');
    await vi.advanceTimersByTimeAsync(25_000);
    expect(got).toEqual(['{"a":1}']);
    expect(r.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(r.settled).toBe(true);
  });

  it('请求发出后服务器一直不回（连回答头都没有）：30 秒后同样放弃', async () => {
    let signal: AbortSignal | undefined;
    const fetchImpl = (_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        signal = init?.signal ?? undefined;
        signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
      });
    const r = track(readEventStream({ url: 'http://x/events', onMessage: () => undefined, fetchImpl: fetchImpl as typeof fetch }));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(r.settled).toBe(true);
    expect(signal?.aborted).toBe(true);
  });

  it('调用方自己停掉（换视频、关浮窗）照常立即结束', async () => {
    const { st, body } = stream();
    const ctrl = new AbortController();
    // 与真实 fetch 一样：请求被停掉时，正在读的回答随之出错
    const fetchImpl = async (_u: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => st.fail(new DOMException('aborted', 'AbortError')));
      return new Response(body);
    };
    const r = track(readEventStream({ url: 'http://x/events', signal: ctrl.signal, onMessage: () => undefined, fetchImpl: fetchImpl as typeof fetch }));
    await vi.advanceTimersByTimeAsync(1_000);
    ctrl.abort();
    await vi.advanceTimersByTimeAsync(10);
    expect(r.settled).toBe(true);
  });
});

describe('无动静上限与服务器心跳一致（C5，不硬编码）', () => {
  it('上限是服务器心跳默认值的 2 倍（服务器改了心跳，这里会提醒一起改）', () => {
    const cfg = fs.readFileSync(new URL('../../../services/backend/vco/config.py', import.meta.url), 'utf8');
    const heartbeat = Number(/sse_heartbeat_s:\s*float\s*=\s*([\d.]+)/.exec(cfg)?.[1]);
    expect(heartbeat).toBeGreaterThan(0);
    expect((sse as Record<string, unknown>).SSE_IDLE_MS).toBe(heartbeat * 2 * 1000);
  });
});
