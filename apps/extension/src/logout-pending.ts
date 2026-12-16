/** 说明书：docs/reference/modules.md 3.1（改这里时同步更新）。留下的刷新令牌只用来作废这一对登录，只发给记下的那个服务器。 */
import { ApiError, createClient } from '@vco/contracts';

export interface LogoutPending {
  refresh: string;
  server: string;
  at: number;
}

/** 与后端 refresh_token_ttl_s 一致（改一处要同时改另一处） */
export const PENDING_TTL_MS = 30 * 24 * 3600 * 1000;
const REVOKE_TIMEOUT_MS = 10_000;

export async function sendRevoke(p: LogoutPending, fetchImpl: typeof fetch = fetch.bind(globalThis)): Promise<'done' | 'retry'> {
  const timed: typeof fetch = (input, init) => fetchImpl(input, { ...init, signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS) });
  try {
    await createClient({ baseUrl: p.server, fetchImpl: timed }).post('/auth/extension/revoke', { refresh_token: p.refresh });
    return 'done';
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 0;
    return status >= 400 && status < 500 && status !== 408 && status !== 429 ? 'done' : 'retry';
  }
}

export async function flushPending(list: LogoutPending[], now: number, send: (p: LogoutPending) => Promise<'done' | 'retry'>): Promise<LogoutPending[]> {
  const left: LogoutPending[] = [];
  for (const p of list) {
    if (now - p.at > PENDING_TTL_MS) continue;
    if ((await send(p)) === 'retry') left.push(p);
  }
  return left;
}

export function blocksLogin(list: LogoutPending[], server: string): boolean {
  return list.some((p) => p.server === server);
}
