import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AudioCapture } from './capture';
import { CaptureSession, POSITION_MS, WINDOW_MS, YT_FILL_MAX_MS, afterPrefetch, aSourceFailed, gapFillRange, positionReport, prefetchRange, sourcePlan, ytFillEnd } from './session';

describe('YouTube 那一次预读补到哪里（ISS-058）', () => {
  it('开头：补到来源 A 开始有声音的地方，不再只补 30 秒（真实 cPhNntK07XE：从 10.4 秒开始，来源 A 从 50 秒起）', () => {
    expect(ytFillEnd(10_394, 50_001, 52_000, true)).toBe(50_001);
  });
  it('开头：来源 A 还没有声音时补到播放器已缓冲的末尾', () => {
    expect(ytFillEnd(0, null, 47_000, true)).toBe(47_000);
  });
  it('开头：最长 60 秒', () => {
    expect(ytFillEnd(5_000, null, 140_000, true)).toBe(5_000 + YT_FILL_MAX_MS);
  });
  it('开头：都不知道时补 30 秒', () => {
    expect(ytFillEnd(20_000, null, null, true)).toBe(20_000 + WINDOW_MS);
  });
  it('拖动后：仍按原来的规则，最长 30 秒（用户 2026-10-13 选“收回，拖动后仍最长 30 秒”）', () => {
    expect(ytFillEnd(100_000, 150_000, 150_000, false)).toBe(100_000 + WINDOW_MS);
    expect(ytFillEnd(100_000, null, 112_000, false)).toBe(112_000);
    expect(ytFillEnd(100_000, null, null, false)).toBe(100_000 + WINDOW_MS);
  });
});

describe('什么时候报告播放位置、带不带“正在等字幕”（ISS-063）', () => {
  const base = { playing: true, autoPaused: false, prefetching: false, sinceLastMs: POSITION_MS };
  it('播放中每 2 秒一次，不带等字幕', () => {
    expect(positionReport(base)).toEqual({ waiting: false });
    expect(positionReport({ ...base, sinceLastMs: POSITION_MS - 1 })).toBeNull();
  });
  it('只有插件自己暂停等字幕时才带“正在等字幕”；你自己暂停着不报告', () => {
    expect(positionReport({ ...base, playing: false, autoPaused: true })).toEqual({ waiting: true });
    expect(positionReport({ ...base, playing: false })).toBeNull();
  });
  it('预读中不报告（快进中的位置不是真实位置）', () => {
    expect(positionReport({ ...base, prefetching: true })).toBeNull();
    expect(positionReport({ ...base, playing: false, autoPaused: true, prefetching: true })).toBeNull();
  });
});

describe('来源 A 算不算失效', () => {
  it('播放满 10 秒一帧都没拿到', () => {
    expect(aSourceFailed(0, 0, 10_000)).toBe(false);
    expect(aSourceFailed(0, 0, 10_001)).toBe(true);
    expect(aSourceFailed(1, 1, 60_000)).toBe(false); // 拿到过：暂时没有新数据不算失效
  });
  it('收到 50 帧却一帧都没解出声音', () => {
    expect(aSourceFailed(49, 0, 0)).toBe(false);
    expect(aSourceFailed(50, 0, 0)).toBe(true);
    expect(aSourceFailed(50, 1, 0)).toBe(false);
  });
});

describe('能不能预读、要不要改边看边出', () => {
  const base = { aCovers: false, bCovers: false, usingB: true, jobActive: true, hidden: false, durationMs: 120_000, now: 100_000, cooldownUntil: 0, platform: 'x' as const, allowance: false, aGone: false };
  it('都满足时能预读；此时不改边看边出', () => {
    expect(sourcePlan(base)).toEqual({ canFill: true, live: false });
  });
  it('开关关、任务不在进行、页面在后台、直播（没有长度）、你刚操作过：不能预读，当前位置没有提前声音时边看边出', () => {
    for (const o of [{ usingB: false }, { jobActive: false }, { hidden: true }, { durationMs: 0 }, { cooldownUntil: 100_001 }]) expect(sourcePlan({ ...base, ...o })).toEqual({ canFill: false, live: true });
  });
  it('YouTube 每次开头 / 拖动后只预读一次', () => {
    expect(sourcePlan({ ...base, platform: 'youtube', allowance: true }).canFill).toBe(true);
    expect(sourcePlan({ ...base, platform: 'youtube', allowance: false })).toEqual({ canFill: false, live: true });
  });
  it('YouTube 来源 A 已判定不可用（ISS-106 审查高 1，真实 p6Xg6Yzx97s）：像 X 一样可以接着预读，不再边看边出', () => {
    expect(sourcePlan({ ...base, platform: 'youtube', allowance: false, aGone: true })).toEqual({ canFill: true, live: false });
    expect(sourcePlan({ ...base, platform: 'youtube', allowance: false, aGone: true, hidden: true })).toEqual({ canFill: false, live: true }); // 其他条件照旧
  });
  it('当前位置已有来源 A 或预读过的声音：不边看边出', () => {
    expect(sourcePlan({ ...base, usingB: false, aCovers: true }).live).toBe(false);
    expect(sourcePlan({ ...base, usingB: false, bCovers: true }).live).toBe(false);
  });
});

describe('预读哪一段', () => {
  const x = { may: true, t: 10_000, durationMs: 300_000, hasTap: false, aCovers: false, bCovers: false, sinceSeekMs: 1e9, opening: true, aNext: null, bufferedEnd: null, bAhead: null };
  it('X：开头读 30 秒；60 秒以内的短视频一次读完', () => {
    expect(prefetchRange(x)).toEqual([10_000, 10_000 + WINDOW_MS]);
    expect(prefetchRange({ ...x, durationMs: 60_000 })).toEqual([10_000, 60_000]);
  });
  it('X：已预读的部分不足 10 秒时读下一段；快到片尾不再读', () => {
    expect(prefetchRange({ ...x, bAhead: 20_001 })).toBeNull();
    expect(prefetchRange({ ...x, bAhead: 20_000 })).toBeNull(); // 正好剩 10 秒：还不读
    expect(prefetchRange({ ...x, bAhead: 19_999 })).toEqual([19_999, 19_999 + WINDOW_MS]);
    expect(prefetchRange({ ...x, durationMs: 20_400, bAhead: 19_999 })).toBeNull(); // 已读到片尾前 0.5 秒以内
    expect(prefetchRange({ ...x, t: 299_000 })).toBeNull(); // 片尾最后 1 秒
  });
  it('不超过视频长度；不足 1 秒不读；不能预读时不读', () => {
    expect(prefetchRange({ ...x, durationMs: 70_000, t: 50_000 })).toEqual([50_000, 70_000]);
    expect(prefetchRange({ ...x, durationMs: 20_500, bAhead: 19_999 })).toBeNull(); // 只剩 0.5 秒可读
    expect(prefetchRange({ ...x, may: false })).toBeNull();
  });
  it('YouTube：只补来源 A 没有的部分；拖动后先等 2 秒；开头补到来源 A 开始有声音的地方', () => {
    const yt = { ...x, hasTap: true, aNext: 50_000, bufferedEnd: 47_000 };
    expect(prefetchRange(yt)).toEqual([10_000, 50_000]);
    expect(prefetchRange({ ...yt, aCovers: true })).toBeNull();
    expect(prefetchRange({ ...yt, bCovers: true })).toBeNull();
    expect(prefetchRange({ ...yt, opening: false, sinceSeekMs: 2_000 })).toBeNull();
    expect(prefetchRange({ ...yt, opening: false, sinceSeekMs: 2_001 })).toEqual([10_000, 10_000 + WINDOW_MS]);
  });
});

describe('YouTube 接着预读（ISS-106）', () => {
  // M4.11 真实冒烟格子 2：开头预读到 44.2 秒，来源 A 从 50.0 秒开始
  const g = { t: 36_000, durationMs: 657_000, bAhead: 44_200, aNext: 50_000, aAtStart: false };
  it('预读末尾与来源 A 起点之间有空档、预读末尾离当前位置不足 10 秒：读这段空档', () => {
    expect(gapFillRange(g)).toEqual([44_200, 50_000]);
  });
  it('预读末尾之后来源 A 还没有声音（判定不可用之前的 10 秒内；判定不可用之后见 sourcePlan aGone）：读下一个 30 秒', () => {
    expect(gapFillRange({ ...g, aNext: null })).toEqual([44_200, 44_200 + WINDOW_MS]);
  });
  it('预读末尾还远（10 秒及以上）：先不读', () => {
    expect(gapFillRange({ ...g, t: 34_200 })).toBeNull();
    expect(gapFillRange({ ...g, t: 34_201 })).toEqual([44_200, 50_000]);
  });
  it('空档不足 1 秒、预读末尾处已有来源 A 的声音：不读', () => {
    expect(gapFillRange({ ...g, aNext: 45_100 })).toBeNull(); // 空档 0.9 秒
    expect(gapFillRange({ ...g, aNext: 45_200 })).toEqual([44_200, 45_200]);
    expect(gapFillRange({ ...g, aAtStart: true })).toBeNull();
  });
  it('当前位置不在预读里（正常播放中播到来源 A 拿不到的地方）：不读，仍改边看边出（用户 2026-10-12 的选择）', () => {
    expect(gapFillRange({ ...g, bAhead: null })).toBeNull();
  });
  it('最多读 30 秒；不超过视频长度；已读到片尾前 0.5 秒以内或片尾最后 1 秒不读', () => {
    expect(gapFillRange({ ...g, aNext: 200_000 })).toEqual([44_200, 44_200 + WINDOW_MS]);
    expect(gapFillRange({ ...g, durationMs: 48_000 })).toEqual([44_200, 48_000]);
    expect(gapFillRange({ ...g, t: 43_000, bAhead: 47_600, durationMs: 48_000 })).toBeNull();
    expect(gapFillRange({ ...g, t: 47_000, durationMs: 48_000 })).toBeNull();
  });
});

describe('预读结束后怎么办', () => {
  const base = { failures: 0, platform: 'x' as const, ytFailNoted: false, resume: true };
  const none = { covered: false, stopB: false, note: false, seek: false, play: false, cooldown: false, hold: false };
  it('成功：记为已覆盖；原来在播放（或在等字幕）就准备好再继续', () => {
    expect(afterPrefetch('ok', base)).toEqual({ ...none, covered: true, hold: true });
    expect(afterPrefetch('ok', { ...base, resume: false })).toEqual({ ...none, covered: true });
  });
  it('连续失败 2 次：不再预读', () => {
    expect(afterPrefetch('timeout', { ...base, failures: 2 })).toEqual({ ...none, stopB: true, hold: true });
    expect(afterPrefetch('timeout', { ...base, failures: 1 })).toEqual({ ...none, hold: true });
  });
  it('YouTube 那一次失败提示一次（拖动、你操作引起的不算失败）', () => {
    const yt = { ...base, platform: 'youtube' as const, failures: 1 };
    expect(afterPrefetch('error', yt).note).toBe(true);
    expect(afterPrefetch('error', { ...yt, ytFailNoted: true }).note).toBe(false);
    expect(afterPrefetch('moved', yt).note).toBe(false);
    expect(afterPrefetch('aborted', yt).note).toBe(false);
  });
  it('你在预读中拖动：按拖动处理，原来在播放就继续', () => {
    expect(afterPrefetch('moved', base)).toEqual({ ...none, seek: true, play: true });
    expect(afterPrefetch('moved', { ...base, resume: false })).toEqual({ ...none, seek: true });
  });
  it('你在预读中点击 / 按键：不替你继续，30 秒内不预读、不自动暂停', () => {
    expect(afterPrefetch('aborted', base)).toEqual({ ...none, cooldown: true });
  });
});

describe('预读用的无声声音处理对象：不再需要时关闭（M2.9 审查指出只经代码核对）', () => {
  let closed = 0;
  class FakeAudioContext {
    state = 'running';
    outputLatency = 0.02;
    destination = {};
    createGain() {
      return { gain: { value: 1 }, connect: (x: unknown) => x };
    }
    createConstantSource() {
      return { connect: (x: unknown) => x, start: () => undefined };
    }
    resume() {
      return Promise.resolve();
    }
    close() {
      closed++;
      return Promise.resolve();
    }
  }

  function session(limited: () => string | null = () => null) {
    closed = 0;
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('MediaStreamTrackProcessor', function MediaStreamTrackProcessor() {});
    vi.stubGlobal('window', { setInterval: () => 1 });
    vi.stubGlobal('document', { hidden: false });
    // 暂停着的 X 视频：能预读（有 captureStream、preservesPitch），但暂停中不会真的去预读
    const video = { captureStream: () => ({}), preservesPitch: true, paused: true, ended: false, seeking: false, currentTime: 5, duration: 120, buffered: { length: 0 }, addEventListener: () => undefined, removeEventListener: () => undefined };
    const capture = { video, isStopped: false, liveEnabled: false, setLive: () => undefined, beatNow: () => undefined, cloneTrack: () => null } as unknown as AudioCapture;
    return new CaptureSession(capture, { platform: 'x', buffering: true, ask: async () => null, isAd: () => false, limited, onState: () => undefined });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('任务结束（停止录音会话）时关闭', async () => {
    const s = session();
    await s.start();
    expect(closed).toBe(0);
    s.stop();
    expect(closed).toBe(1);
    s.stop(); // 重复停止不再处理
    expect(closed).toBe(1);
  });

  it('遇到平台限制（不再预读）时关闭', async () => {
    const s = session(() => 'captcha');
    await s.start();
    expect(s.limitedBy).toBe('captcha');
    expect(closed).toBe(1);
  });

  it('预读连续失败、本次任务不再预读时关闭', async () => {
    const s = session();
    await s.start();
    (s as unknown as { failB(): void }).failB();
    expect(closed).toBe(1);
  });
});
