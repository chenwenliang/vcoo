import { describe, expect, it } from 'vitest';
import type { ExtensionTokens } from '@vco/contracts';
import { keepRefreshed } from './token-refresh';

const t: ExtensionTokens = { access_token: 'acc-new', access_expires_at: 0, refresh_token: 'ref-new', user_id: 'usr_1' };

function harness(refresh: string | undefined) {
  const s = { gen: 0, refresh, stored: [] as string[], dropped: 0 };
  return {
    s,
    deps: {
      gen: () => s.gen,
      currentRefresh: async () => s.refresh,
      currentAccess: async () => (s.refresh === 'ref-of-new-login' ? 'acc-of-new-login' : null),
      store: async (x: ExtensionTokens) => {
        s.stored.push(x.refresh_token);
        s.refresh = x.refresh_token;
      },
      drop: async () => {
        s.dropped += 1;
        s.refresh = undefined;
      },
    },
  };
}

describe('续期回来后（F04.11：退出时正在续期）', () => {
  it('没有退出：保存新凭据', async () => {
    const h = harness('ref-old');
    expect(await keepRefreshed(t, 0, 'ref-old', h.deps)).toBe('acc-new');
    expect(h.s.stored).toEqual(['ref-new']);
  });

  it('续期期间退出了：丢弃，不保存，插件保持未登录', async () => {
    const h = harness(undefined);
    h.s.gen = 1;
    expect(await keepRefreshed(t, 0, 'ref-old', h.deps)).toBeNull();
    expect(h.s.stored).toEqual([]);
    expect(h.s.refresh).toBeUndefined();
  });

  it('续期期间重新登录了（凭据已换）：不覆盖新登录，改用新登录的访问令牌（不会被当成未登录）', async () => {
    const h = harness('ref-of-new-login');
    expect(await keepRefreshed(t, 0, 'ref-old', h.deps)).toBe('acc-of-new-login');
    expect(h.s.refresh).toBe('ref-of-new-login');
    expect(h.s.stored).toEqual([]);
  });

  it('保存的那一刻退出了：存完再清掉', async () => {
    const h = harness('ref-old');
    const store = h.deps.store;
    h.deps.store = async (x) => {
      await store(x);
      h.s.gen = 1; // 保存过程中退出
    };
    expect(await keepRefreshed(t, 0, 'ref-old', h.deps)).toBeNull();
    expect(h.s.dropped).toBe(1);
    expect(h.s.refresh).toBeUndefined();
  });
});
