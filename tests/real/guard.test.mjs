import { describe, expect, it } from 'vitest';
import { AccessGuard, classify, GuardStop, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';

/** 内存中的访问记录与时钟（不写本机文件、不真的等待） */
function fake(start = Date.parse('2026-10-10T03:00:00Z')) {
  let t = start;
  const store = { opens: [] };
  const waits = [];
  const g = new AccessGuard({ script: 'test', now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; }, log: { read: () => store, write: () => undefined } });
  return { g, store, waits, advance: (ms) => (t += ms) };
}

describe('真实网站访问规则（ISS-032）', () => {
  it('识别网站与视频；本机网站与插件页面不计数', () => {
    expect(classify('https://www.youtube.com/watch?v=RcGyVTAoXEU&t=3')).toEqual({ site: 'youtube', video: 'youtube:RcGyVTAoXEU' });
    expect(classify('https://x.com/NASA/status/123')).toEqual({ site: 'x', video: 'x:123' });
    expect(classify('http://127.0.0.1:8710/login')).toBeNull();
    expect(classify('chrome-extension://abc/popup.html')).toBeNull();
  });

  it('每次运行 YouTube 最多 3 个、X 最多 2 个；超出抛 GuardStop（先问用户）', async () => {
    const { g } = fake();
    for (const v of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']) await g.before(`https://www.youtube.com/watch?v=${v}`);
    await expect(g.before('https://www.youtube.com/watch?v=ddddddddddd')).rejects.toBeInstanceOf(GuardStop);
    await g.before('https://x.com/a/status/1');
    await g.before('https://x.com/a/status/2');
    await expect(g.before('https://x.com/a/status/3')).rejects.toBeInstanceOf(GuardStop);
  });

  it('同一网站两次打开至少间隔 60 秒（自动等待）；不同网站互不影响', async () => {
    const { g, waits } = fake();
    await g.before('https://www.youtube.com/watch?v=aaaaaaaaaaa');
    await g.before('https://x.com/a/status/1');
    expect(waits).toEqual([]);
    await g.before('https://www.youtube.com/watch?v=bbbbbbbbbbb');
    expect(waits).toEqual([60_000]);
  });

  it('同一视频每天最多 1 次（跨运行，按访问记录）；第二天可以', async () => {
    const a = fake();
    await a.g.before('https://www.youtube.com/watch?v=aaaaaaaaaaa');
    const b = new AccessGuard({ script: 'test2', now: () => Date.parse('2026-10-10T09:00:00Z'), sleep: async () => undefined, log: { read: () => a.store, write: () => undefined } });
    await expect(b.before('https://www.youtube.com/watch?v=aaaaaaaaaaa')).rejects.toBeInstanceOf(GuardStop);
    const c = new AccessGuard({ script: 'test3', now: () => Date.parse('2026-10-11T09:00:00Z'), sleep: async () => undefined, log: { read: () => a.store, write: () => undefined } });
    await expect(c.before('https://www.youtube.com/watch?v=aaaaaaaaaaa')).resolves.toMatchObject({ site: 'youtube' });
  });

  it('用户同意的一次性例外：列出的视频当天可打开第 2 次，第 3 次仍停；没列出的仍只 1 次（M2.9 Q3）', async () => {
    const a = fake();
    await a.g.before('https://www.youtube.com/watch?v=aaaaaaaaaaa');
    await a.g.before('https://www.youtube.com/watch?v=bbbbbbbbbbb');
    const b = new AccessGuard({ script: 'test2', now: () => Date.parse('2026-10-10T09:00:00Z'), sleep: async () => undefined, log: { read: () => a.store, write: () => undefined }, secondOpen: ['youtube:aaaaaaaaaaa'] });
    await expect(b.before('https://www.youtube.com/watch?v=aaaaaaaaaaa')).resolves.toMatchObject({ site: 'youtube' });
    await expect(b.before('https://www.youtube.com/watch?v=aaaaaaaaaaa')).rejects.toBeInstanceOf(GuardStop);
    await expect(b.before('https://www.youtube.com/watch?v=bbbbbbbbbbb')).rejects.toBeInstanceOf(GuardStop);
  });

  it('用户逐次同意的排查例外：allowToday 给出今天最多打开次数', async () => {
    const a = fake();
    await a.g.before('https://x.com/a/status/9');
    const b = new AccessGuard({ script: 'test2', now: () => Date.parse('2026-10-10T09:00:00Z'), sleep: async () => undefined, log: { read: () => a.store, write: () => undefined }, allowToday: { 'x:9': 3 } });
    await b.before('https://x.com/a/status/9');
    await b.before('https://x.com/a/status/9');
    await expect(b.before('https://x.com/a/status/9')).rejects.toBeInstanceOf(GuardStop);
  });

  it('识别到平台限制后本轮停止：不再打开任何真实网站页面', async () => {
    const { g } = fake();
    const page = { url: () => 'https://www.google.com/sorry/index?continue=x', goto: async () => undefined, evaluate: async () => '' };
    await expect(g.open(page, 'https://www.youtube.com/watch?v=aaaaaaaaaaa')).rejects.toBeInstanceOf(PlatformLimited);
    await expect(g.before('https://x.com/a/status/1')).rejects.toBeInstanceOf(GuardStop);
  });

  it('页面文字提示（机器人验证、请求过多、X 登录墙）', async () => {
    const mk = (url, text) => ({ url: () => url, goto: async () => undefined, evaluate: async (fn) => (String(fn).includes('innerText') ? text : null) });
    await expect(fake().g.open(mk('https://www.youtube.com/watch?v=aaaaaaaaaaa', "Sign in to confirm you're not a bot"), 'https://www.youtube.com/watch?v=aaaaaaaaaaa')).rejects.toBeInstanceOf(PlatformLimited);
    await expect(fake().g.open(mk('https://x.com/a/status/1', 'Rate limit exceeded'), 'https://x.com/a/status/1')).rejects.toBeInstanceOf(PlatformLimited);
    await expect(fake().g.open(mk('https://x.com/i/flow/login', ''), 'https://x.com/a/status/1')).rejects.toBeInstanceOf(PlatformLimited);
    await expect(fake().g.open(mk('https://x.com/a/status/1', 'normal post'), 'https://x.com/a/status/1')).resolves.toMatchObject({ site: 'x' });
  });

  it('四种结果；AutomationControlled 只在交付前 YouTube 冒烟中使用', () => {
    expect(statusOf(null)).toBe(STATUS.PASS);
    expect(statusOf(new PlatformLimited('youtube', 'x'))).toBe(STATUS.LIMITED);
    expect(statusOf(new GuardStop('x'))).toBe(STATUS.MANUAL);
    expect(statusOf(new Error('x'))).toBe(STATUS.FAIL);
    expect(launchArgs('/d').join(' ')).not.toContain('AutomationControlled');
    expect(launchArgs('/d', { smoke: 'x' }).join(' ')).not.toContain('AutomationControlled');
    expect(launchArgs('/d', { smoke: 'youtube' }).join(' ')).toContain('AutomationControlled');
  });
});
