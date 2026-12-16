// @vitest-environment jsdom
// ISS-179（PLAN-023-v2，原型 PROTO-001-v26）：有字幕的视频开始翻译时先等第一句译文。规则复用 BufferGate（6 / 15 / 8 秒）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUFFER } from '../capture/buffering';
import { OURS_MS, TICK_MS } from '../capture/video-control';
import { CaptionHold } from './caption-hold';
import { OverlayController, type PageAdapter } from './controller';
import { DEFAULT_STYLE, type SourceCue } from './model';
import type { ToContent, ToWorker } from './protocol';
import type { CueEvent } from '@vco/contracts';

/** 原文：从 first 毫秒起每 4.2 秒一句，每句 3.6 秒 */
const lines = (first: number, n = 60): SourceCue[] => Array.from({ length: n }, (_, i) => ({ start_ms: first + i * 4200, end_ms: first + i * 4200 + 3600, text: `Line ${i}.` }));
const cue = (c: SourceCue, i: number, job = 'job_1'): CueEvent => ({ schema_version: 1, job_id: job, version_id: 'v1', cue_id: `c${i}`, revision: 1, start_ms: c.start_ms, end_ms: c.end_ms, source_text: c.text, target_text: `译 ${c.text}`, finalized: true, epoch: 0, sentence_id: `c${i}` }) as CueEvent;

describe('CaptionHold（只做判断）', () => {
  const run = (h: CaptionHold, src: SourceCue[], tr: SourceCue[], o: Partial<Parameters<CaptionHold['step']>[0]> = {}) => {
    h.update(src, tr);
    const t = o.t ?? 0;
    return h.step({ now: 0, t, playing: true, durationMs: 600_000, on: true, ad: false, nextDone: CaptionHold.nextDone(src, tr, t), ...o });
  };

  it('马上要说话还没译文：停；往后 6 秒都准备好：继续，开始阶段结束', () => {
    const src = lines(1000);
    const h = new CaptionHold();
    expect(run(h, src, [], { t: 0 })).toBe('pause');
    expect(h.gate.autoPaused).toBe(true);
    expect(run(h, src, src.slice(0, 8), { t: 0, now: 1000, playing: false })).toBe('play');
    expect(h.phase).toBe(false);
    expect(run(h, src, src.slice(0, 8), { t: 40_000 })).toBe(null); // 结束后不再停
  });

  it('片头没人说话（Q2）：离第一句 6 秒以上照常放；不到 6 秒还没译文才停', () => {
    const src = lines(20_000);
    const h = new CaptionHold();
    expect(run(h, src, [], { t: 2000 })).toBe(null);
    expect(h.phase).toBe(true); // 片头算“准备好”，但开始阶段不结束
    expect(run(h, src, [], { t: 13_900 })).toBe(null);
    expect(run(h, src, [], { t: 14_100 })).toBe('pause');
  });

  it('当前位置之后第一句已有译文：不停，开始阶段结束', () => {
    const src = lines(1000);
    const h = new CaptionHold();
    expect(run(h, src, src.slice(0, 40), { t: 0 })).toBe(null);
    expect(h.phase).toBe(false);
  });

  it('最多停 15 秒：先继续并记下提示（约 8 秒），之后不再停', () => {
    const src = lines(1000);
    const h = new CaptionHold();
    expect(run(h, src, [], { t: 0, now: 0 })).toBe('pause');
    expect(run(h, src, [], { t: 0, now: BUFFER.maxWaitMs, playing: false })).toBe(null);
    expect(run(h, src, [], { t: 0, now: BUFFER.maxWaitMs + 1, playing: false })).toBe('play');
    expect(h.gate.slowNoteUntil).toBe(BUFFER.maxWaitMs + 1 + BUFFER.slowNoteMs);
    expect(h.phase).toBe(false);
    expect(run(h, src, [], { t: 5000, now: BUFFER.maxWaitMs + 2000 })).toBe(null);
  });

  it('广告：停住中就放开、不判断，开始阶段不结束；广告完了再判断', () => {
    const src = lines(1000);
    const h = new CaptionHold();
    expect(run(h, src, [], { ad: true })).toBe(null);
    expect(h.phase).toBe(true);
    expect(run(h, src, [], {})).toBe('pause');
    expect(run(h, src, [], { ad: true, playing: false })).toBe('play');
    expect(h.phase).toBe(true);
  });

  it('关闭开关 / 任务不在进行 / 你关了字幕：放开，不再停', () => {
    const src = lines(1000);
    const h = new CaptionHold();
    expect(run(h, src, [])).toBe('pause');
    expect(run(h, src, [], { on: false, playing: false })).toBe('play');
    expect(h.phase).toBe(false);
    expect(run(h, src, [], { t: 0 })).toBe(null);
  });

  it('你在停住时按播放：以你为准，不再停；没停住时按播放不影响', () => {
    const src = lines(1000);
    const h = new CaptionHold();
    h.userPlayed(0);
    expect(h.phase).toBe(true);
    expect(run(h, src, [])).toBe('pause');
    h.userPlayed(100);
    expect(h.gate.autoPaused).toBe(false);
    expect(h.phase).toBe(false);
    expect(run(h, src, [], { now: 200 })).toBe(null);
  });

  it('你自己暂停：插件不替你继续（没停住时不判断继续）', () => {
    const src = lines(1000);
    const h = new CaptionHold();
    expect(run(h, src, src.slice(0, 1), { t: 0, playing: false })).toBe(null);
    expect(h.gate.autoPaused).toBe(false);
  });

  it('开始阶段内拖动（Q3）：在新位置重新判断；阶段结束后拖动不停', () => {
    const src = lines(1000);
    const h = new CaptionHold();
    expect(run(h, src, [])).toBe('pause');
    expect(run(h, src, src.slice(0, 40), { t: 180_000, playing: false })).toBe(null); // 拖到 3:00，还没好：仍在等
    expect(run(h, src, [...src.slice(0, 40), ...src.slice(42, 50)], { t: 180_000, playing: false })).toBe('play');
    expect(run(h, src, src.slice(0, 50), { t: 230_000 })).toBe(null); // 结束后拖到没译文的地方：不停
  });

  it('字幕偏移为负（判断时间小于 0，审查中-1）：第一批到了马上继续，不等满 15 秒', () => {
    const src = lines(1000);
    const h = new CaptionHold();
    expect(run(h, src, [], { t: -3000, now: 0 })).toBe('pause');
    expect(run(h, src, src.slice(0, 8), { t: -3000, now: 1000, playing: false })).toBe('play');
    expect(h.gate.slowNoteUntil).toBe(0);
  });

  it('后面已没有句子：不停；剩不足 6 秒：不停（BufferGate 现有规则）', () => {
    const src = lines(1000, 3);
    const h = new CaptionHold();
    expect(run(h, src, [], { t: 20_000 })).toBe(null);
    expect(h.phase).toBe(false);
    const h2 = new CaptionHold();
    expect(run(h2, lines(1000), [], { t: 596_000 })).toBe(null);
  });

  it('“已准备好”包括第一句之前、句子之间的空白与已有译文的句子', () => {
    const src = lines(1000, 3);
    const h = new CaptionHold();
    h.update(src, [src[0]]);
    expect(h.gate.readyUntil(0)).toBe(src[1].start_ms); // 片头 + 第 1 句 + 空白，到第 2 句开始
    expect(h.gate.readyUntil(-5000)).toBe(src[1].start_ms); // 第一句之前（负的判断时间）也算
    expect(h.gate.readyUntil(src[1].start_ms + 10)).toBe(null);
    h.update(src, [src[0], src[1], src[2]]);
    expect(h.gate.readyUntil(0)).toBeGreaterThan(20 * 3_600_000); // 最后一句之后都算准备好
  });

  it('没翻译成功的句子（PLAN-023-v3：后台推送 / 快照）也算准备好：停住时马上继续，不等满 15 秒', () => {
    const src = lines(1000);
    const failed: [number, number][] = src.slice(0, 8).map((c) => [c.start_ms, c.end_ms]);
    const h = new CaptionHold();
    expect(run(h, src, [], { t: 0, now: 0 })).toBe('pause');
    expect(CaptionHold.nextDone(src, [], 0, failed)).toBe(true);
    h.update(src, [], failed);
    expect(h.step({ now: 1000, t: 0, playing: false, durationMs: 600_000, on: true, ad: false, nextDone: CaptionHold.nextDone(src, [], 0, failed) })).toBe('play');
    expect(h.phase).toBe(false);
  });

  it('一句分几行、整句没翻译成功：时间段盖住的各行都算准备好；时间段外的不算', () => {
    const src = lines(1000, 4);
    const h = new CaptionHold();
    h.update(src, [], [[src[0].start_ms, src[1].end_ms]]); // 第 1、2 行是同一句
    expect(h.gate.readyUntil(0)).toBe(src[2].start_ms);
    expect(CaptionHold.nextDone(src, [], src[1].start_ms, [[src[0].start_ms, src[1].end_ms]])).toBe(true);
    expect(CaptionHold.nextDone(src, [], src[2].start_ms, [[src[0].start_ms, src[1].end_ms]])).toBe(false);
  });
});

// ---------------- 浮窗里接上（controller.ts） ----------------

function fakeRuntime() {
  const sent: ToWorker[] = [];
  let onMessage: ((m: ToContent) => void) | null = null;
  const port = { postMessage: (m: ToWorker) => sent.push(m), onMessage: { addListener: (fn: (m: ToContent) => void) => (onMessage = fn) }, onDisconnect: { addListener: () => undefined } };
  (globalThis as unknown as { chrome: unknown }).chrome = { runtime: { id: 'test', connect: () => port } };
  return { sent, deliver: (m: ToContent) => onMessage?.(m) };
}

/** jsdom 的视频不会播放：自己记播放位置与暂停状态 */
function fakeVideo() {
  const v = document.createElement('video');
  let paused = false;
  let t = 0;
  Object.defineProperty(v, 'paused', { get: () => paused });
  Object.defineProperty(v, 'ended', { get: () => false });
  Object.defineProperty(v, 'duration', { get: () => 600 });
  Object.defineProperty(v, 'currentTime', { get: () => t, set: (x: number) => ((t = x), v.dispatchEvent(new Event('seeking'))) });
  const play = vi.fn(async () => {
    paused = false;
    v.dispatchEvent(new Event('play'));
  });
  const pause = vi.fn(() => {
    paused = true;
    v.dispatchEvent(new Event('pause'));
  });
  v.play = play;
  v.pause = pause;
  document.body.append(v);
  return { v, play, pause, get paused() { return paused; }, advance: (ms: number) => !paused && (t += ms / 1000), userPlay: () => ((paused = false), v.dispatchEvent(new Event('play'))) };
}

describe('浮窗接上开头等字幕', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const KEY = 'youtube:aaaaaaaaaaa';
  const SRC = lines(1000);
  const session = (o: Partial<Extract<ToContent, { type: 'session' }>> = {}, job = 'job_1', status = 'running'): ToContent => ({
    type: 'session', key: KEY, job: { id: job, status: status as 'running', version_id: 'v1', target_language: 'zh' }, cues: [], source: SRC, style: DEFAULT_STYLE, bilingual: true, position: null, hidden: false, uiLang: 'zh', simulated: false, ...o,
  });

  function setup(isAd = () => false) {
    const rt = fakeRuntime();
    const fv = fakeVideo();
    const url = { key: KEY, found: true };
    const p: PageAdapter = { platform: 'youtube', controlsPx: 0, find: async (keys) => (url.found && keys.includes(url.key) ? { key: url.key, video: fv.v, player: fv.v } : null), pageKey: () => url.key, isAd };
    const ctrl = new OverlayController(p);
    ctrl.start();
    const view = () => (ctrl as unknown as { view: { statusEl: HTMLElement; footLeft: HTMLElement } }).view;
    const status = () => view().statusEl.textContent;
    const foot = () => view().footLeft.textContent;
    const step = async (ms: number) => {
      for (let x = 0; x < ms; x += TICK_MS) {
        fv.advance(TICK_MS);
        await vi.advanceTimersByTimeAsync(TICK_MS);
      }
    };
    return { rt, fv, ctrl, status, foot, step, url };
  }
  async function begin(t: ReturnType<typeof setup>, s = session()) {
    t.rt.deliver({ type: 'jobs', entries: [{ key: KEY, jobId: 'job_1' }] });
    await vi.advanceTimersByTimeAsync(0);
    t.rt.deliver(s);
    await t.step(TICK_MS);
  }

  it('新任务开始：停住、“正在准备字幕…”、底部“跟随播放”；译文到了自动继续、显示译文', async () => {
    const t = setup();
    await begin(t);
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
    expect(t.status()).toBe('正在准备字幕…');
    expect(t.foot()).toBe('跟随播放');
    for (const [i, c] of SRC.slice(0, 8).entries()) t.rt.deliver({ type: 'cue', key: KEY, cue: cue(c, i) });
    await t.step(TICK_MS * 2);
    expect(t.fv.play).toHaveBeenCalledTimes(1);
    await t.step(1500);
    expect(t.status()).toBe('翻译中');
  });

  it('等满 15 秒先继续，底部“字幕准备较慢，先继续播放”，之后不再停', async () => {
    const t = setup();
    await begin(t);
    await t.step(BUFFER.maxWaitMs + 500);
    expect(t.fv.play).toHaveBeenCalledTimes(1);
    expect(t.foot()).toBe('字幕准备较慢，先继续播放');
    await t.step(BUFFER.slowNoteMs + 500);
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
  });

  it('你在停住时按播放：不再停；插件自己的播放不算你的操作', async () => {
    const t = setup();
    await begin(t);
    await t.step(OURS_MS + TICK_MS);
    t.fv.userPlay();
    await t.step(5000);
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
    expect(t.status()).toBe('这一句还在翻译，先显示原文');
  });

  it('字幕缓冲关闭：不停', async () => {
    const t = setup();
    await begin(t, session({ buffering: false }));
    await t.step(3000);
    expect(t.fv.pause).not.toHaveBeenCalled();
  });

  it('同一任务重读快照（断线重连）：不重新开始；刷新页面（新的浮窗）接着看：重新开始（Q4）', async () => {
    const t = setup();
    await begin(t);
    t.fv.userPlay();
    await t.step(OURS_MS + TICK_MS);
    t.rt.deliver(session());
    await t.step(2000);
    expect(t.fv.pause).toHaveBeenCalledTimes(1); // 重读快照不再停
    const t2 = setup();
    await begin(t2);
    expect(t2.fv.pause).toHaveBeenCalledTimes(1);
  });

  it('停住时任务停止 / 需要处理：马上继续', async () => {
    for (const st of ['cancelled', 'blocked_configuration']) {
      const t = setup();
      await begin(t);
      t.rt.deliver({ type: 'status', key: KEY, status: st as 'cancelled' });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.fv.play).toHaveBeenCalledTimes(1);
    }
  });

  it('停住时你关了这个视频的字幕：马上继续，再显示也不再停', async () => {
    const t = setup();
    await begin(t);
    t.rt.deliver({ type: 'visible', key: KEY, on: false });
    await t.step(TICK_MS);
    expect(t.fv.play).toHaveBeenCalledTimes(1);
    t.rt.deliver({ type: 'visible', key: KEY, on: true });
    await t.step(3000);
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
  });

  it('广告期间不停；广告完了再停', async () => {
    let ad = true;
    const t = setup(() => ad);
    await begin(t);
    await t.step(2000);
    expect(t.fv.pause).not.toHaveBeenCalled();
    ad = false;
    await t.step(TICK_MS * 2);
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
  });

  it('已保存字幕、没有原文（录声音的视频）、已结束的任务：不停', async () => {
    for (const s of [session({ saved: { versionId: 'v1', partial: true, shared: false, missing: [] } }, ''), session({ source: [] }), session({}, 'job_1', 'completed')]) {
      const t = setup();
      await begin(t, s);
      await t.step(2000);
      expect(t.fv.pause).not.toHaveBeenCalled();
    }
  });

  it('浏览器不让继续播放（广告开始时放开被拒）：开始阶段结束，之后不再停（审查中-3）', async () => {
    let ad = false;
    const t = setup(() => ad);
    await begin(t);
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
    t.fv.play.mockImplementationOnce(() => Promise.reject(new Error('NotAllowed')));
    ad = true; // 广告：放开但开始阶段本不结束
    await t.step(TICK_MS);
    const hold = (t.ctrl as unknown as { hold: { h: CaptionHold } | null }).hold;
    expect(hold).not.toBeNull();
    expect(hold!.h.phase).toBe(false); // 改前：放开被拒后开始阶段仍在
    ad = false;
    t.fv.userPlay();
    await t.step(3000);
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
  });

  it('字幕偏移为负（-3 秒）：第一批到了马上继续，不等满 15 秒（审查中-1）', async () => {
    const t = setup();
    await begin(t, session({ style: { ...DEFAULT_STYLE, offsetMs: -3000 } }));
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
    for (const [i, c] of SRC.slice(0, 8).entries()) t.rt.deliver({ type: 'cue', key: KEY, cue: cue(c, i) });
    await t.step(TICK_MS * 2);
    expect(t.fv.play).toHaveBeenCalledTimes(1);
    expect(t.foot()).not.toBe('字幕准备较慢，先继续播放');
  });

  it('停住时网址换成别的视频（站内换视频）：不替新视频播放', async () => {
    const t = setup();
    await begin(t);
    t.url.key = 'youtube:bbbbbbbbbbb';
    await t.step(1500); // 每秒重新认视频：认不到原来的任务
    expect(t.fv.play).not.toHaveBeenCalled();
    expect((t.ctrl as unknown as { hold: unknown }).hold).toBeNull();
  });

  it('停住时后台推送这一批没翻译成功（PLAN-023-v3）：马上继续，不等满 15 秒；显示不变（Q11 = A）', async () => {
    const t = setup();
    await begin(t);
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
    t.rt.deliver({ type: 'failed', key: 'youtube:bbbbbbbbbbb', ranges: SRC.slice(0, 8).map((c) => [c.start_ms, c.end_ms]) }); // 别的视频的：不算
    await t.step(TICK_MS * 2);
    expect(t.fv.play).not.toHaveBeenCalled();
    t.rt.deliver({ type: 'failed', key: KEY, ranges: SRC.slice(0, 8).map((c) => [c.start_ms, c.end_ms]) });
    await t.step(TICK_MS * 2);
    expect(t.fv.play).toHaveBeenCalledTimes(1);
    expect(t.foot()).not.toBe('字幕准备较慢，先继续播放');
    await t.step(1500);
    expect(t.status()).toBe('这一句还在翻译，先显示原文'); // 任务进行中显示照旧
  });

  it('刷新页面接着看、刚结束的一句有译文、下一句还没有：停住等字幕时不再留上一句，只写“正在准备字幕…”（PLAN-039）', async () => {
    const t = setup();
    t.fv.v.currentTime = (SRC[0].end_ms + 200) / 1000; // 第一句刚结束 0.2 秒，在再留的 1.5 秒里
    await begin(t, session({ cues: [cue(SRC[0], 0)] }));
    expect(t.fv.pause).toHaveBeenCalledTimes(1);
    expect(t.status()).toBe('正在准备字幕…');
    expect((t.ctrl as unknown as { view: { targetEl: HTMLElement } }).view.targetEl.textContent).toBe(''); // 准备中再留：“译 Line 0.”
  });

  it('刷新页面接着看、快照里第一批已标为没翻译成功（PLAN-023-v3）：不停', async () => {
    const t = setup();
    await begin(t, session({ failed: SRC.slice(0, 8).map((c) => [c.start_ms, c.end_ms]) }));
    await t.step(2000);
    expect(t.fv.pause).not.toHaveBeenCalled();
  });

  it('停住时暂时认不到视频（网址没变、视频还在页面上）：放开，不让视频一直停着（审查低-1）', async () => {
    const t = setup();
    await begin(t);
    t.url.found = false;
    await t.step(1500);
    expect(t.fv.play).toHaveBeenCalledTimes(1);
  });
});
