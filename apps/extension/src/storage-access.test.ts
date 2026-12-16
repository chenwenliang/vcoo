// C5 T1（R-P2-23）：两处存储限制为只给插件自己读；方法不存在或调用失败时在插件后台日志里留一条明确的记录（不影响使用）。
// 限制在浏览器里是否真的生效由浏览器测试 tests/e2e/c5.spec.ts 实测（真实 Chromium）。
import { describe, expect, it, vi } from 'vitest';
import { restrictStorage } from './storage-access';

describe('登录凭据只给插件自己用（C5 T1）', () => {
  it('两处存储都要求只给插件自己读', async () => {
    const local = { setAccessLevel: vi.fn(async () => undefined) };
    const session = { setAccessLevel: vi.fn(async () => undefined) };
    const log = vi.fn();
    await restrictStorage({ local, session }, log);
    expect(local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    expect(session.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    expect(log).not.toHaveBeenCalled();
  });

  it('调用失败：留一条记录，写明是哪一处；另一处照常限制', async () => {
    const local = { setAccessLevel: vi.fn(async () => Promise.reject(new Error('boom'))) };
    const session = { setAccessLevel: vi.fn(async () => undefined) };
    const log = vi.fn();
    await restrictStorage({ local, session }, log);
    expect(session.setAccessLevel).toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toContain('storage.local');
  });

  it('浏览器没有这个方法：同样留记录，不报错', async () => {
    const log = vi.fn();
    await expect(restrictStorage({ local: {}, session: { setAccessLevel: async () => undefined } }, log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toContain('storage.local');
  });
});
