// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayController, type PageAdapter } from './controller';
import { KEEPALIVE_MS, type ToContent, type ToWorker } from './protocol';
import { DEFAULT_STYLE } from './model';
import { WATCH_HANDOFF_MS } from './watch-time';
import type { CueEvent } from '@vco/contracts';

/** 模拟插件长连接：记录浮窗发给后台的消息，并可模拟后台发来的消息 */
function fakeRuntime() {
  const sent: ToWorker[] = [];
  let onMessage: ((m: ToContent) => void) | null = null;
  const port = {
    postMessage: (m: ToWorker) => sent.push(m),
    onMessage: { addListener: (fn: (m: ToContent) => void) => (onMessage = fn) },
    onDisconnect: { addListener: () => undefined },
  };
  (globalThis as unknown as { chrome: unknown }).chrome = { runtime: { id: 'test', connect: () => port } };
  return { sent, deliver: (m: ToContent) => onMessage?.(m) };
}

const page: PageAdapter = { platform: 'youtube', controlsPx: 0, find: async () => null, pageKey: () => null };

describe('插件后台保持唤醒（审查 P3 第 6 条：只在本页有任务时）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('没有任务的页面不唤醒；有任务后定期唤醒；任务列表清空后不再唤醒', async () => {
    const rt = fakeRuntime();
    new OverlayController(page).start();
    const pings = () => rt.sent.filter((m) => m.type === 'ping').length;
    expect(rt.sent[0]).toEqual({ type: 'hello', platform: 'youtube' });
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 3);
    expect(pings()).toBe(0); // 无任务：不唤醒
    rt.deliver({ type: 'jobs', entries: [{ key: 'youtube:abcdefghijk', jobId: 'job_1' }] });
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 3);
    expect(pings()).toBe(3); // 有任务：每 20 秒一次
    rt.deliver({ type: 'jobs', entries: [] });
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS * 3);
    expect(pings()).toBe(3); // 任务列表清空：不再唤醒
  });
});

describe('换视频时浮窗不认错视频（C4）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const A = 'youtube:aaaaaaaaaaa';
  const B = 'youtube:bbbbbbbbbbb';
  const session = (key: string, saved = false): ToContent => ({
    type: 'session',
    key,
    job: { id: saved ? '' : `job_${key}`, status: 'running', version_id: `v_${key}`, target_language: 'zh' },
    cues: [],
    source: [],
    style: DEFAULT_STYLE,
    bilingual: true,
    position: null,
    hidden: false,
    uiLang: 'zh',
    simulated: false,
    ...(saved ? { saved: { versionId: `ver_${key}`, partial: false, shared: false, missing: [] } } : {}),
  });

  /** platform：youtube 时网址里的视频由 url.key 决定；x 时网址不能确定视频 */
  function setup(platform: 'youtube' | 'x' = 'youtube') {
    const rt = fakeRuntime();
    const video = document.createElement('video');
    document.body.append(video);
    const url = { key: A };
    let finds = 0;
    const p: PageAdapter = {
      platform,
      controlsPx: 0,
      find: async (keys) => {
        finds++;
        return keys.includes(url.key) ? { key: url.key, video, player: video } : null;
      },
      pageKey: () => (platform === 'youtube' ? url.key : null),
    };
    const ctrl = new OverlayController(p);
    ctrl.start();
    const view = () => (ctrl as unknown as { view: { visible: boolean } | null }).view;
    return { rt, video, url, ctrl, view, finds: () => finds };
  }
  const tick = () => vi.advanceTimersByTimeAsync(0);
  const opens = (sent: ToWorker[], key: string) => sent.filter((m) => m.type === 'open' && m.key === key).length;

  it('收到的字幕不是眼前这个视频的（R-P2-19 兜底）：1 秒内重新请求眼前的视频', async () => {
    const t = setup();
    t.url.key = B;
    t.rt.deliver({ type: 'jobs', entries: [{ key: A, jobId: 'job_a' }, { key: B, jobId: 'job_b' }] });
    await tick();
    expect(opens(t.rt.sent, B)).toBe(1);
    t.rt.deliver(session(A)); // 晚到的 A
    await vi.advanceTimersByTimeAsync(1000);
    expect(opens(t.rt.sent, B)).toBe(2); // 改前：一直是 1，浮窗一直空白
    t.rt.deliver(session(B));
    await tick();
    expect(t.view()?.visible).toBe(true);
  });

  it('YouTube 网址已换成 B、浮窗还记着 A：跳转 / 倍速不把位置报给 A，不显示 A 的字幕，马上重新认视频（R-P2-20）', async () => {
    const t = setup();
    t.rt.deliver({ type: 'jobs', entries: [{ key: A, jobId: 'job_a' }] });
    await tick();
    t.rt.deliver(session(A));
    await tick();
    expect(t.view()?.visible).toBe(true);
    t.url.key = B; // 站内换视频：网址先变，视频元素还是同一个
    t.rt.sent.length = 0;
    const before = t.finds();
    vi.setSystemTime(Date.now() + 10_000); // 跳出播放位置的节流间隔
    t.video.dispatchEvent(new Event('seeked'));
    t.video.dispatchEvent(new Event('ratechange'));
    expect(t.rt.sent.filter((m) => m.type === 'playback')).toEqual([]); // 改前：报给 job_A
    expect(t.view()?.visible).toBe(false); // 改前：仍显示 A 的字幕
    await tick();
    expect(t.finds()).toBeGreaterThan(before); // 不等 1 秒的检查
  });

  it('看已保存字幕时：网址已换，“上次看到”不记到 A 名下（R-P2-20）', async () => {
    const t = setup();
    t.rt.deliver({ type: 'jobs', entries: [{ key: A, versionId: `ver_${A}` }] });
    await tick();
    t.rt.deliver(session(A, true));
    await tick();
    t.url.key = B;
    t.rt.sent.length = 0;
    vi.setSystemTime(Date.now() + 60_000);
    t.video.dispatchEvent(new Event('timeupdate'));
    expect(t.rt.sent.filter((m) => m.type === 'watch')).toEqual([]);
  });

  it('换视频前排着的那次位置上报（节流后延迟发出）：到时网址已换，不报给 A（R-P2-20）', async () => {
    const t = setup();
    t.rt.deliver({ type: 'jobs', entries: [{ key: A, jobId: 'job_a' }] });
    await tick();
    t.rt.deliver(session(A));
    await tick();
    vi.setSystemTime(Date.now() + 10_000);
    t.video.dispatchEvent(new Event('seeked')); // 立即报一次
    t.video.dispatchEvent(new Event('seeked')); // 3 秒内第二次：排到 3 秒后再报
    t.rt.sent.length = 0;
    (t.ctrl as unknown as { check: () => Promise<void> }).check = async () => undefined; // 不重新认视频：保持换视频后 1 秒检查前的状态
    t.url.key = B;
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.rt.sent.filter((m) => m.type === 'playback')).toEqual([]);
  });

  it('看已保存字幕：排着的“上次看到”到时网址已换，不记到 A 名下（R-P2-20）', async () => {
    const t = setup();
    t.rt.deliver({ type: 'jobs', entries: [{ key: A, versionId: `ver_${A}` }] });
    await tick();
    t.rt.deliver(session(A, true));
    await tick();
    vi.setSystemTime(Date.now() + 60_000);
    t.video.dispatchEvent(new Event('timeupdate')); // 立即报一次
    t.video.dispatchEvent(new Event('timeupdate')); // 排到 15 秒后
    t.rt.sent.length = 0;
    (t.ctrl as unknown as { check: () => Promise<void> }).check = async () => undefined; // 不重新认视频：保持换视频后 1 秒检查前的状态
    t.url.key = B;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(t.rt.sent.filter((m) => m.type === 'watch')).toEqual([]);
  });

  it('网址没换：照常报位置；X（网址不能确定视频）照旧', async () => {
    for (const platform of ['youtube', 'x'] as const) {
      const t = setup(platform);
      if (platform === 'x') t.url.key = A;
      t.rt.deliver({ type: 'jobs', entries: [{ key: A, jobId: 'job_a' }] });
      await tick();
      t.rt.deliver(session(A));
      await tick();
      t.rt.sent.length = 0;
      vi.setSystemTime(Date.now() + 10_000);
      t.video.dispatchEvent(new Event('seeked'));
      expect(t.rt.sent.filter((m) => m.type === 'playback')).toHaveLength(1);
      expect(t.view()?.visible).toBe(true);
    }
  });
});

describe('字幕浮窗固定高度、拉手、换句只换文字（PLAN-039，ISS-241）', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const A = 'youtube:aaaaaaaaaaa';
  const line = (id: string, start: number, end: number, target: string): CueEvent => ({ schema_version: 1, job_id: 'job_a', version_id: 'v_a', cue_id: id, revision: 1, epoch: 0, start_ms: start, end_ms: end, source_text: `src ${id}`, target_text: target, finalized: true, sentence_id: id });
  const session = (extra: Partial<Extract<ToContent, { type: 'session' }>> = {}): ToContent => ({
    type: 'session',
    key: A,
    job: { id: 'job_a', status: 'running', version_id: 'v_a', target_language: 'zh' },
    cues: [line('l1', 1000, 2000, '第一句'), line('l2', 5000, 6000, '第二句')],
    source: [],
    style: DEFAULT_STYLE,
    bilingual: true,
    position: null,
    hidden: false,
    uiLang: 'zh',
    simulated: false,
    ...extra,
  });

  async function setup(extra: Partial<Extract<ToContent, { type: 'session' }>> = {}) {
    const rt = fakeRuntime();
    const video = document.createElement('video');
    document.body.append(video);
    const p: PageAdapter = { platform: 'youtube', controlsPx: 0, find: async (keys) => (keys.includes(A) ? { key: A, video, player: video } : null), pageKey: () => A };
    const ctrl = new OverlayController(p);
    ctrl.start();
    rt.deliver({ type: 'jobs', entries: [{ key: A, jobId: 'job_a' }] });
    await vi.advanceTimersByTimeAsync(0);
    rt.deliver(session(extra));
    await vi.advanceTimersByTimeAsync(0);
    const inner = () => (ctrl as unknown as { view: { targetEl: HTMLElement; footLeft: HTMLElement; statusEl: HTMLElement; resizeBtn: HTMLButtonElement; on: { onResize(p: string, y: number): void; onResizeKey(d: number): void; onResetStyle(): void; onBilingual(): void; onSaveStyle(s: unknown): void } } }).view;
    const at = async (ms: number) => {
      Object.defineProperty(video, 'currentTime', { value: ms / 1000, configurable: true });
      video.dispatchEvent(new Event('timeupdate'));
      await vi.advanceTimersByTimeAsync(0);
      return inner().targetEl.textContent;
    };
    const state = () => ctrl as unknown as { layout: { H: number; lo: number; hi: number; top: boolean }; session: { heights: unknown; style: { size: number } }; userScrollAt: number; resize: unknown };
    const heights = () => rt.sent.filter((m) => m.type === 'height');
    return { rt, ctrl, video, at, view: inner, state, heights };
  }

  it('上一句结束 1.5 秒内继续显示，超过才清空；正在播放的那一行照常', async () => {
    const t = await setup();
    expect(await t.at(1500)).toBe('第一句');
    expect(await t.at(2300)).toBe('第一句'); // 改前：空
    expect(await t.at(3450)).toBe('第一句');
    expect(await t.at(3550)).toBe('');
    expect(await t.at(5200)).toBe('第二句');
  });

  it('“正在准备字幕…”、登录失效时不再留上一句', async () => {
    const t = await setup();
    t.ctrl.setLive({ jobId: 'job_a', epoch: 0, active: true, net: 'ok', ahead: false, preparing: true });
    expect(await t.at(2300)).toBe('');
    expect(t.view().statusEl.textContent).toBe('正在准备字幕…');
    t.ctrl.setLive(null);
    expect(await t.at(2300)).toBe('第一句');
    t.rt.deliver({ type: 'auth' });
    expect(await t.at(2400)).toBe('');
  });

  it('看字幕时长不变：再留的是还没翻译好的灰色原文时，空隙照样算看（时长按“开始 ≤ 时间 < 结束”判断，再留只是显示；Plan 第十节）', async () => {
    // 第一句只有原文（还在翻译），第二句已有译文；不开字幕缓冲（不停住等字幕）
    const t = await setup({ cues: [line('l2', 5000, 6000, '第二句')], source: [{ start_ms: 1000, end_ms: 2000, text: 'Hello one.' }], buffering: false });
    Object.defineProperty(t.video, 'paused', { value: false, configurable: true });
    expect(await t.at(2300)).toBe('Hello one.'); // 再留的灰色原文
    t.rt.sent.length = 0;
    (t.ctrl as unknown as { watchClock: { take(): unknown } }).watchClock.take(); // 从这里起算
    await vi.advanceTimersByTimeAsync(WATCH_HANDOFF_MS + 1000);
    const items = [...t.rt.sent.flatMap((m) => (m.type === 'watchTime' ? m.items : [])), ...(t.ctrl as unknown as { watchClock: { take(): { ms: number }[] } }).watchClock.take()];
    expect(items.reduce((a, x) => a + x.ms, 0)).toBeGreaterThanOrEqual(WATCH_HANDOFF_MS); // 改成按显示判断（灰色原文算没准备好）时为 0
  });

  it('切到别的标签页再回来（画面停止刷新、视频照走、中途没有视频事件）：高度不变；回来按当时的播放时间显示，空隙里照样再留上一句（Plan 第十二节测试做法调整 3）', async () => {
    // 这台机器上的测试浏览器做不出“页面在后台”（复核中-3）：这里接管画面刷新，后台 = 排着的刷新不跑，回来才跑
    const frames = new Map<number, FrameRequestCallback>();
    let fid = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => (frames.set(++fid, cb), fid));
    vi.stubGlobal('cancelAnimationFrame', (n: number) => void frames.delete(n));
    const frame = () => {
      const cbs = [...frames.values()];
      frames.clear();
      for (const cb of cbs) cb(performance.now());
    };
    const setHidden = (hidden: boolean) => {
      Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const setTime = (ms: number) => Object.defineProperty(t.video, 'currentTime', { value: ms / 1000, configurable: true });
    const t = await setup();
    try {
      Object.defineProperty(t.video, 'paused', { value: false, configurable: true });
      expect(await t.at(1500)).toBe('第一句');
      frame();
      const H = t.state().layout.H;
      const box = (t.view() as unknown as { box: HTMLElement }).box;
      const px = box.style.height;
      expect(px).not.toBe('');
      const sent = t.heights().length;
      // 后台 3 秒（浏览器照常每秒跑一次定时检查）：视频走到 2.3 秒，没有 timeupdate、画面不刷新
      setHidden(true);
      for (let ms = 1500; ms <= 2300; ms += 100) {
        setTime(ms);
        await vi.advanceTimersByTimeAsync(375);
      }
      setHidden(false);
      frame();
      expect(t.view().targetEl.textContent).toBe('第一句'); // 上一句结束后 0.3 秒：再留；改前：空
      expect(t.state().layout.H).toBe(H);
      expect(box.style.height).toBe(px);
      // 后台期间什么都不跑（页面被冻结）：视频走到 4 秒，回来第一帧就按 4 秒显示——超过 1.5 秒，清空
      setHidden(true);
      setTime(4000);
      setHidden(false);
      frame();
      expect(t.view().targetEl.textContent).toBe('');
      expect(box.style.height).toBe(px);
      expect(await t.at(5200)).toBe('第二句');
      frame();
      expect(t.state().layout.H).toBe(H);
      expect(box.style.height).toBe(px);
      expect(t.heights()).toHaveLength(sent); // 进出后台不保存高度
    } finally {
      vi.unstubAllGlobals();
      delete (document as unknown as Record<string, unknown>).visibilityState;
      delete (document as unknown as Record<string, unknown>).hidden;
    }
  });

  it('“这一段还没有字幕”先于再留的上一句（已保存字幕）', async () => {
    const t = await setup({ job: { id: '', status: 'completed', version_id: 'v_a', target_language: 'zh' }, saved: { versionId: 'v_a', partial: true, missing: [[2200, null]] } });
    expect(await t.at(2100)).toBe('第一句');
    expect(await t.at(2300)).toBe('这一段还没有字幕');
  });

  it('迟到字幕落在再留的 1.5 秒里：显示迟到字幕，不被上一句挡住', async () => {
    const t = await setup();
    t.ctrl.setLive({ jobId: 'job_a', epoch: 0, active: true, net: 'ok', ahead: false });
    expect(await t.at(2500)).toBe('第一句');
    t.rt.deliver({ type: 'cue', key: A, cue: line('l0', 300, 900, '迟到的一句') });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.view().targetEl.textContent).toBe('迟到的一句');
    expect(t.view().footLeft.textContent).toBe('延迟字幕 · 时间轴保持原始位置');
  });

  it('本机存的高度坏了：用默认高度；按双语 / 只看译文各用各的', async () => {
    const t = await setup({ height: { bi: { px: 'x', size: 19 }, tgt: { px: 150, size: 19 } } as never });
    expect(t.state().session.heights).toEqual({ tgt: { px: 150, size: 19 } });
    const def = t.state().layout.H;
    t.view().on.onBilingual();
    expect(t.state().layout.H).toBe(150);
    t.view().on.onBilingual();
    expect(t.state().layout.H).toBe(def);
  });

  it('拉手方向键：每次 10 像素，朝哪边按那条边往哪边动；到最高 / 最矮停住，不重复保存', async () => {
    const t = await setup();
    const H = t.state().layout.H;
    expect(t.state().layout.top).toBe(true); // 上边固定，拉手在下边缘
    t.view().on.onResizeKey(1);
    expect(t.heights().at(-1)).toEqual({ type: 'height', platform: 'youtube', mode: 'bi', px: Math.round((H + 10) * 10) / 10, size: 19 });
    expect(t.state().layout.H).toBeCloseTo(H + 10, 1);
    for (let i = 0; i < 200; i++) t.view().on.onResizeKey(-1);
    expect(t.state().layout.H).toBeCloseTo(t.state().layout.lo, 1);
    const n = t.heights().length;
    t.view().on.onResizeKey(-1);
    expect(t.heights()).toHaveLength(n);
  });

  it('拖动拉手：拉动中后台发来会话消息不改正在拉的高度；松开才保存；只点一下不算拉过', async () => {
    const t = await setup();
    const H = t.state().layout.H;
    t.view().on.onResize('start', 300);
    t.view().on.onResize('end', 0);
    expect(t.heights()).toHaveLength(0);
    t.view().on.onResize('start', 300);
    t.view().on.onResize('move', 340);
    expect(t.state().layout.H).toBeCloseTo(H + 40, 1);
    t.rt.deliver(session()); // 重新连上
    await vi.advanceTimersByTimeAsync(0);
    expect(t.state().layout.H).toBeCloseTo(H + 40, 1);
    expect(t.heights()).toHaveLength(0);
    t.view().on.onResize('end', 0);
    expect(t.heights()).toEqual([{ type: 'height', platform: 'youtube', mode: 'bi', px: Math.round((H + 40) * 10) / 10, size: 19 }]);
  });

  it('拉过以后改字号：头尾不变、文字区按比例（Q5）；恢复默认清掉两种模式的高度', async () => {
    const t = await setup({ height: { bi: { px: 200, size: 19 } } });
    expect(t.state().layout.H).toBe(200);
    t.view().on.onSaveStyle({ ...DEFAULT_STYLE, size: 24 });
    await vi.advanceTimersByTimeAsync(0);
    const fr = (t.view() as unknown as { frame(): { base: number } }).frame().base; // jsdom 只量得出内边距和间距
    expect(t.state().layout.H).toBeCloseTo(fr + (200 - fr) * (24 / 19), 1);
    t.view().on.onSaveStyle({ ...DEFAULT_STYLE, size: 19 });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.state().layout.H).toBeCloseTo(200, 6); // 改回原字号：回到拉的高度
    t.view().on.onResetStyle();
    expect(t.state().session.heights).toEqual({});
    expect(t.heights().slice(-2)).toEqual([
      { type: 'height', platform: 'youtube', mode: 'bi', px: null },
      { type: 'height', platform: 'youtube', mode: 'tgt', px: null },
    ]);
  });

  it('拉手上的方向键不算你在滚页面（专注模式补滚不被挡住）；页面上的方向键照旧算', async () => {
    const t = await setup();
    const btn = t.view().resizeBtn;
    btn.focus();
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, composed: true }));
    expect(t.state().userScrollAt).toBe(0);
    expect(t.heights()).toHaveLength(1);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(t.state().userScrollAt).toBeGreaterThan(0);
  });

  it('拉手上按翻页键、空格、Home / End 照旧算你在滚页面（只有上 / 下方向键是调高度；审查低-4）', async () => {
    const t = await setup();
    const btn = t.view().resizeBtn;
    btn.focus();
    for (const key of ['PageDown', 'PageUp', 'Home', 'End', ' ']) {
      t.state().userScrollAt = 0;
      btn.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, composed: true }));
      expect(t.state().userScrollAt, key).toBeGreaterThan(0);
    }
    expect(t.heights()).toHaveLength(0);
  });

  it('拖动拉手时浮窗隐藏（你关掉浮窗）：结束拖动，停在最后的高度并保存；之后不再跟着鼠标（审查低-1）', async () => {
    const t = await setup();
    const H = t.state().layout.H;
    t.view().on.onResize('start', 300);
    t.view().on.onResize('move', 340);
    (t.view().on as unknown as { onClose(): void }).onClose();
    expect(t.state().resize).toBeNull();
    expect(t.heights()).toEqual([{ type: 'height', platform: 'youtube', mode: 'bi', px: Math.round((H + 40) * 10) / 10, size: 19 }]);
    t.view().on.onResize('move', 400);
    expect(t.heights()).toHaveLength(1);
  });

  it('拖动拉手时换了视频：结束拖动并按原来的视频保存，新视频不沿用正在拉的固定边（审查低-1）', async () => {
    const t = await setup();
    const H = t.state().layout.H;
    t.view().on.onResize('start', 300);
    t.view().on.onResize('move', 340);
    t.rt.deliver(session({ key: 'youtube:bbbbbbbbbbb' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.state().resize).toBeNull();
    expect(t.heights()).toEqual([{ type: 'height', platform: 'youtube', mode: 'bi', px: Math.round((H + 40) * 10) / 10, size: 19 }]);
  });
});
