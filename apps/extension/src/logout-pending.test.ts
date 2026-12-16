import { describe, expect, it } from 'vitest';
import { blocksLogin, flushPending, PENDING_TTL_MS, sendRevoke, type LogoutPending } from './logout-pending';

const A = 'https://a.example.com';
const B = 'https://b.example.com';
const pending = (server = A, at = 1_000): LogoutPending => ({ refresh: `r-${server}-${at}`, server, at });
const reply = (status: number, body: unknown = { ok: true }) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('插件断网退出的补做（F04.11）', () => {
  it('发到所属服务器的作废接口，带刷新令牌，不带登录凭据', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    expect(await sendRevoke(pending(B), f)).toBe('done');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${B}/api/v1/auth/extension/revoke`);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ refresh_token: `r-${B}-1000` });
    expect(calls[0].init?.credentials).toBe('same-origin');
    expect(new Headers(calls[0].init?.headers).get('authorization')).toBeNull();
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('服务器明确答复才算完成；没连上、超时、服务器出错、限流都保留', async () => {
    expect(await sendRevoke(pending(), reply(200) as typeof fetch)).toBe('done');
    expect(await sendRevoke(pending(), reply(422, { code: 'request.invalid' }) as typeof fetch)).toBe('done');
    for (const s of [500, 502, 503, 408, 429]) expect(await sendRevoke(pending(), reply(s, { code: 'x' }) as typeof fetch), String(s)).toBe('retry');
    expect(await sendRevoke(pending(), (async () => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch)).toBe('retry');
    expect(await sendRevoke(pending(), (async () => Promise.reject(new DOMException('timeout', 'TimeoutError'))) as typeof fetch)).toBe('retry');
  });

  it('补做：完成的删掉，没完成的留着；超过 30 天的不再补做', async () => {
    const now = 10 * PENDING_TTL_MS;
    const ok = pending(A, now - 1000);
    const fail = pending(B, now - 2000);
    const old = pending(A, now - PENDING_TTL_MS - 1);
    const sent: string[] = [];
    const left = await flushPending([ok, fail, old], now, async (p) => {
      sent.push(p.refresh);
      return p === fail ? 'retry' : 'done';
    });
    expect(left).toEqual([fail]);
    expect(sent).toEqual([ok.refresh, fail.refresh]);
  });

  it('只有当前服务没补完时才不接受登录；别的服务器的不影响', () => {
    expect(blocksLogin([], A)).toBe(false);
    expect(blocksLogin([pending(A)], A)).toBe(true);
    expect(blocksLogin([pending(A)], B)).toBe(false);
  });
});
