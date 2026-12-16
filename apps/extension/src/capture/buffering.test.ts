import { describe, expect, it } from 'vitest';
import { BUFFER, BufferGate, type GateInput } from './buffering';
import { END_GUARD_MS } from './prefetch';

const at = (over: Partial<GateInput>): GateInput => ({ now: 0, t: 0, playing: true, durationMs: 600_000, enabled: true, ...over });

describe('字幕缓冲规则（S2b 3.4）', () => {
  it('开始时当前位置往后 6 秒没准备好：自动暂停；准备到 +6 秒自动继续；之后正常播放到追上前 0.5 秒才再停', () => {
    const g = new BufferGate();
    expect(g.step(at({ t: 0 }))).toBe('pause');
    expect(g.step(at({ now: 1000, t: 0, playing: false }))).toBeNull();
    g.addPrepared(0, 4000);
    expect(g.step(at({ now: 2000, t: 0, playing: false }))).toBeNull(); // 只准备了 4 秒
    g.addPrepared(0, 7000);
    expect(g.step(at({ now: 3000, t: 0, playing: false }))).toBe('play');
    expect(g.step(at({ now: 4000, t: 5000 }))).toBeNull(); // 还有 2 秒，不停
    expect(g.step(at({ now: 5000, t: 6600 }))).toBe('pause'); // 追到 0.4 秒以内
  });

  it('静音段算准备好：后台把静音并入“已准备到”，跨过静音不停', () => {
    const g = new BufferGate();
    g.addPrepared(0, 30_000); // 含 10–20 秒静音
    expect(g.step(at({ t: 0 }))).toBeNull();
    expect(g.step(at({ now: 15_000, t: 15_000 }))).toBeNull();
  });

  it('拖到没处理过的地方：重新要求 6 秒；回到已准备好的范围里不停', () => {
    const g = new BufferGate();
    g.addPrepared(0, 30_000);
    expect(g.step(at({ t: 1000 }))).toBeNull();
    g.seeked();
    expect(g.step(at({ now: 100, t: 120_000 }))).toBe('pause');
    g.addPrepared(120_000, 127_000);
    expect(g.step(at({ now: 2000, t: 120_000, playing: false }))).toBe('play');
    g.seeked();
    expect(g.step(at({ now: 3000, t: 10_000 }))).toBeNull(); // 回退到看过的地方：立即播放
  });

  it('等太久：15 秒后先继续播放并提示一次，之后 60 秒内不再自动暂停', () => {
    const g = new BufferGate();
    expect(g.step(at({ t: 0 }))).toBe('pause');
    expect(g.step(at({ now: BUFFER.maxWaitMs + 1, t: 0, playing: false }))).toBe('play');
    expect(g.slowNoteUntil).toBeGreaterThan(BUFFER.maxWaitMs);
    expect(g.step(at({ now: BUFFER.maxWaitMs + 2000, t: 2000 }))).toBeNull();
    expect(g.step(at({ now: BUFFER.maxWaitMs + BUFFER.slowCooldownMs + 2, t: 60_000 }))).toBe('pause');
  });

  it('你自己按了播放：以你为准，30 秒内不再自动暂停；你自己暂停的不会被自动继续', () => {
    const g = new BufferGate();
    expect(g.step(at({ t: 0 }))).toBe('pause');
    g.userPlayed(1000);
    expect(g.step(at({ now: 2000, t: 1000 }))).toBeNull();
    expect(g.step(at({ now: 1000 + BUFFER.userCooldownMs + 1, t: 31_000 }))).toBe('pause');
    const h = new BufferGate();
    expect(h.step(at({ t: 0, playing: false }))).toBeNull(); // 你暂停着：不动
    h.addPrepared(0, 60_000);
    expect(h.step(at({ now: 100, t: 0, playing: false }))).toBeNull(); // 准备好了也不替你继续
  });

  it('开关关闭 / 任务结束：从不暂停；自动暂停中立即放开', () => {
    const g = new BufferGate();
    expect(g.step(at({ t: 0, enabled: false }))).toBeNull();
    expect(g.step(at({ t: 0 }))).toBe('pause');
    expect(g.step(at({ now: 100, t: 0, playing: false, enabled: false }))).toBe('play');
  });

  it('快结束时不停：剩不足 6 秒（最后一小截要等视频结束才处理，停了只会白等）', () => {
    const g = new BufferGate();
    expect(g.step(at({ t: 597_000 }))).toBeNull();
    g.seeked();
    expect(g.step(at({ t: 594_500 }))).toBeNull();
    expect(g.step(at({ t: 593_000 }))).toBe('pause');
  });

  it('ISS-182：有片尾留白（录音路径传 END_GUARD_MS）时“快结束不停”的界线后移；不传（有字幕视频开头等字幕，ISS-179）时不变', () => {
    const g = new BufferGate(END_GUARD_MS);
    g.seeked();
    expect(g.step(at({ t: 593_000 }))).toBeNull(); // 离留白不足 6 秒
    expect(g.step(at({ t: 600_000 - END_GUARD_MS - BUFFER.aheadMs - 1000 }))).toBe('pause');
  });

  it('预读完停在原处：按自动暂停处理，准备好就继续', () => {
    const g = new BufferGate();
    g.holdAfterPrefetch(0);
    g.addPrepared(0, 7000);
    expect(g.step(at({ now: 500, t: 0, playing: false }))).toBe('play');
  });

  it('ISS-182 审查中-1：片尾附近预读后（预读只读到片尾前 END_GUARD_MS），准备到那里就继续，不等满 15 秒', () => {
    for (const left of [3000, 5000, 6500]) {
      const g = new BufferGate(END_GUARD_MS);
      const t = 600_000 - left;
      g.holdAfterPrefetch(0);
      g.addPrepared(t - 1000, 600_000 - END_GUARD_MS);
      expect(g.step(at({ now: 500, t, playing: false })), `剩 ${left} 毫秒`).toBe('play');
      expect(g.slowNoteUntil).toBe(0);
    }
  });
});

describe('你在预读中操作（S2b 独立审查后）', () => {
  it('以你为准：放开自动暂停、不替你继续，30 秒内不再自动暂停', () => {
    const g = new BufferGate();
    g.holdAfterPrefetch(0);
    g.userActed(100);
    expect(g.autoPaused).toBe(false);
    expect(g.step(at({ now: 200, t: 0, playing: false }))).toBeNull();
    expect(g.step(at({ now: 1000, t: 1000 }))).toBeNull(); // 你自己按播放后：冷却期内不暂停
    expect(g.step(at({ now: 100 + BUFFER.userCooldownMs + 1, t: 31_000 }))).toBe('pause');
  });
});
