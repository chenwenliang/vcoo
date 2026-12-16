import { describe, expect, it } from 'vitest';
import { subtitlesReady, WATCH_STEP_CAP_MS, WatchClock, type WatchState } from './watch-time';

const on: WatchState = { versionId: 'sub_a', playing: true, shown: true, visible: true, preparing: false, ready: true };

/** 从 t0 起每秒走一步，共 n 秒，每一步的状态由 f(第几秒) 给出 */
function run(c: WatchClock, n: number, f: (i: number) => Partial<WatchState> = () => ({}), t0 = 0) {
  for (let i = 0; i <= n; i++) c.step(t0 + i * 1000, { ...on, ...f(i) });
  return t0 + n * 1000;
}

const total = (c: WatchClock) => c.take().reduce((a, x) => a + x.ms, 0);

describe('看双语字幕的时长（F18.1b）', () => {
  it('播放中、浮窗显示、有译文：按真实时间计', () => {
    const c = new WatchClock();
    run(c, 60);
    expect(c.take()).toEqual([{ versionId: 'sub_a', ms: 60_000 }]);
    expect(c.take()).toEqual([]); // 取走后清空
  });

  it.each([
    ['暂停', { playing: false }],
    ['浮窗隐藏', { shown: false }],
    ['切到别的页签', { visible: false }],
    ['字幕缓冲快进预读', { preparing: true }],
    ['没有字幕', { versionId: null }],
    ['字幕没准备好', { ready: false }],
  ])('%s：不计', (_, off) => {
    const c = new WatchClock();
    run(c, 60, (i) => (i >= 10 && i < 40 ? off : {}));
    expect(total(c)).toBe(30_000); // 0–10 与 40–60 秒
  });

  it('字幕没准备好：不计', () => {
    const c = new WatchClock();
    run(c, 20, (i) => ({ ready: i >= 10 }));
    expect(total(c)).toBe(10_000);
  });

  it('字幕准备好（口径 A）：有译文、句子之间的停顿、片尾都算；还没任何译文、译文未到、未处理的地方、停止后未翻的不算', () => {
    expect(subtitlesReady(true, 'translated')).toBe(true);
    expect(subtitlesReady(true, 'none')).toBe(true); // 句子之间的停顿
    expect(subtitlesReady(true, 'failed')).toBe(true); // 这一句没翻译成功（其余都有）
    expect(subtitlesReady(false, 'none')).toBe(false); // 还没有任何译文
    expect(subtitlesReady(true, 'pending')).toBe(false);
    expect(subtitlesReady(true, 'gap')).toBe(false);
    expect(subtitlesReady(true, 'stopped')).toBe(false);
  });

  it('跳着看：只记实际看的；拖动那一下不计；往回重看再计一遍', () => {
    const c = new WatchClock();
    // 看 60 秒 → 拖动（seeking，不算播放）5 秒 → 再看 60 秒；视频位置不影响计时
    run(c, 125, (i) => (i > 60 && i <= 65 ? { playing: false } : {}));
    expect(total(c)).toBe(120_000);
  });

  it('页面被节流或电脑休眠：一步最多计 2.5 秒', () => {
    const c = new WatchClock();
    c.step(0, on);
    c.step(60_000, on);
    expect(total(c)).toBe(WATCH_STEP_CAP_MS);
  });

  it('换了一份字幕：分开记', () => {
    const c = new WatchClock();
    const t = run(c, 10);
    run(c, 10, (i) => ({ versionId: 'sub_b', ready: i > 0 }), t + 1000);
    expect(c.take()).toEqual([
      { versionId: 'sub_a', ms: 11_000 }, // 换之前那一秒还算原来那份
      { versionId: 'sub_b', ms: 9_000 },
    ]);
  });
});
