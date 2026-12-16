import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioCapture, afterSendFailure, collecting, jobStatusAction, type CaptureDeps, type SendResult } from './capture';
import type { SegmentBody } from '../segment/protocol';
import type { AudioRules } from '../segment/rules';
import type { ChunkBody } from './model';
import type { SegLink } from './seglink';

const RULES: AudioRules = { format: 'opus', bitrate: 24000, vad_on: 0.5, vad_off: 0.35, min_gap_s: 0.2, min_speech_s: 0.3, min_seg_s: 2, target_seg_s: 6, max_seg_s: 10, lead_keep_s: 0.1, idle_flush_s: 2.5, ahead_flush_s: 8, ahead_stall_s: 5, ahead_stall_window_s: 30, ahead_quiet_flush_s: 0.5 };

describe('上传失败后怎么办（F07.3）', () => {
  it('可重试的（断网、服务暂时不可用）：等一下再试', () => {
    expect(afterSendFailure({ retry: true }, 0)).toBe('retry');
  });
  it('单包不合格：丢这一包、换段继续；连续 5 次停止录音并通知后台', () => {
    expect(afterSendFailure({ retry: false, code: 'request.invalid' }, 4)).toBe('skip');
    expect(afterSendFailure({ retry: false, code: 'request.invalid' }, 5)).toBe('stop');
  });
  it('任务“需要处理”：暂停上传', () => {
    expect(afterSendFailure({ retry: false, code: 'job.not_capturing', status: 'blocked_configuration' }, 0)).toBe('hold');
  });
  it('其余：停止录音；登录失效、已不在录音时不再通知后台', () => {
    expect(afterSendFailure({ retry: false, code: 'server' }, 0)).toBe('stop');
    expect(afterSendFailure({ retry: false, code: 'auth' }, 0)).toBe('stop-quiet');
    expect(afterSendFailure({ retry: false, code: 'not_capturing', status: 'completed' }, 0)).toBe('stop-quiet');
  });
});

describe('任务状态变化时录音怎么办', () => {
  it('需要处理暂停；进行中继续；其余停止', () => {
    expect(jobStatusAction('blocked_configuration')).toBe('hold');
    for (const s of ['running', 'awaiting_capture', 'created', 'probing']) expect(jobStatusAction(s)).toBe('resume');
    for (const s of ['completed', 'partial', 'failed', 'cancelled']) expect(jobStatusAction(s)).toBe('stop');
  });
});

describe('此刻该不该收集边看边录的声音', () => {
  const on = { stopped: false, holding: false, srcChanged: false, refreshing: false, paused: false, ended: false, seeking: false, readyState: 4, rate: 1, ad: false, hasReader: true, liveOn: true, offVideo: false };
  it('正常播放中收集', () => {
    expect(collecting(on)).toBe(true);
  });
  it('停止、暂停上传、换来源、暂停、播完、拖动中、卡顿、广告、没接上声音、边看边录关着、网址里已换成别的视频（C5，ISS-174）：不收集', () => {
    for (const o of [{ stopped: true }, { holding: true }, { srcChanged: true }, { refreshing: true }, { paused: true }, { ended: true }, { seeking: true }, { readyState: 2 }, { ad: true }, { hasReader: false }, { liveOn: false }, { offVideo: true }]) expect(collecting({ ...on, ...o })).toBe(false);
  });
  it('倍速 0.25–4 之外不收集', () => {
    expect(collecting({ ...on, rate: 0.25 })).toBe(true);
    expect(collecting({ ...on, rate: 4 })).toBe(true);
    expect(collecting({ ...on, rate: 0.2 })).toBe(false);
    expect(collecting({ ...on, rate: 4.5 })).toBe(false);
  });
});

describe('YouTube 换视频后不再收新视频的声音（C5 T11，ISS-174）', () => {
  /** 浏览器的录音接口：测试里手动送一块块声音（48 kHz 单声道，每块 0.1 秒） */
  function fakeAudio() {
    const waiting: ((r: { done: boolean; value?: unknown }) => void)[] = [];
    const queued: unknown[] = [];
    let ts = 0;
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal(
      'MediaStreamTrackProcessor',
      class {
        readable = {
          getReader: () => ({
            read: () => new Promise((resolve) => (queued.length ? resolve({ done: false, value: queued.shift() }) : waiting.push(resolve))),
            cancel: async () => undefined,
          }),
        };
      },
    );
    const frame = () => {
      const n = 4800;
      const d = { numberOfFrames: n, sampleRate: 48000, numberOfChannels: 1, format: 'f32-planar', timestamp: ts, copyTo: (a: Float32Array) => a.fill(0.1), close: () => undefined };
      ts += 100_000;
      return d;
    };
    /** 送 seconds 秒声音 */
    const feed = async (seconds: number) => {
      for (let i = 0; i < Math.round(seconds * 10); i++) {
        const d = frame();
        const w = waiting.shift();
        if (w) w({ done: false, value: d });
        else queued.push(d);
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    return { feed };
  }

  function fakeVideo() {
    const v = new EventTarget() as EventTarget & Record<string, unknown>;
    Object.assign(v, { paused: false, ended: false, seeking: false, readyState: 4, playbackRate: 1, currentTime: 0, isConnected: true });
    const stream = { getAudioTracks: () => [{ clone: () => ({ stop: () => undefined }) }], addEventListener: () => undefined };
    v.captureStream = () => stream;
    return v as unknown as HTMLVideoElement;
  }

  /** 假的切段连接（ISS-181 S3）：记下交给切段器的声音；测试里手动“切回”一段 */
  function fakeLink() {
    const pushes: { epoch: number; source: string; start: number; n: number }[] = [];
    const formats: string[] = [];
    let onSeg: (b: SegmentBody) => void = () => undefined;
    let onLost: (ms: number) => void = () => undefined;
    const link = {
      push: (epoch: number, source: string, start: number, pcm: Int16Array) => pushes.push({ epoch, source, start, n: pcm.length }),
      position: () => undefined,
      setFormat: (f: string) => formats.push(f),
      end: async () => undefined,
      close: () => undefined,
    };
    const bind = (s: (b: SegmentBody) => void, l: (ms: number) => void) => ((onSeg = s), (onLost = l), link as unknown as SegLink);
    const seg = (start: number, end: number, source: 'a' | 'b' | 'c' = 'c', epoch = 0): void => onSeg({ epoch, seq: start, source, start_frame: start, end_frame: end, audio_start_frame: start, format: 'opus', audio: 'AAAA', sha256: '0'.repeat(64), anchors: [] });
    return { pushes, formats, bind, seg, lost: (ms: number) => onLost(ms) };
  }

  async function start(send: (b: ChunkBody) => SendResult = () => ({ ok: true })) {
    const audio = fakeAudio();
    const state = { off: false };
    const sent: ChunkBody[] = [];
    const link = fakeLink();
    const deps = {
      send: async (_job: string, b: ChunkBody) => {
        const r = send(b);
        if (r.ok) sent.push(b);
        return r;
      },
      end: () => undefined,
      beat: () => undefined,
      onState: () => undefined,
      isAd: () => false,
      offVideo: () => state.off,
      link: (_j: string, _r: AudioRules, onSeg: (b: SegmentBody) => void, onLost: (ms: number) => void) => link.bind(onSeg, onLost),
    } as CaptureDeps;
    const r = await AudioCapture.prepare(fakeVideo(), deps);
    if (!r.ok) throw new Error(r.reason);
    await r.capture.begin('job_1', RULES);
    return { cap: r.capture, audio, state, sent, link };
  }

  /** 交给切段器的声音（帧） */
  const pushed = (t: { link: { pushes: { n: number; source: string }[] } }, source = 'c') => t.link.pushes.filter((p) => p.source === source).reduce((n, p) => n + p.n, 0);
  const settle = () => new Promise((r) => setTimeout(r, 30));
  let cap: AudioCapture | null = null;

  afterEach(async () => {
    await cap?.stop('user', false);
    cap = null;
    vi.unstubAllGlobals();
  });

  it('网址换成别的视频后：边看边录再来的声音不交给切段器；换之前录到的照常交', async () => {
    const t = await start();
    cap = t.cap;
    await t.audio.feed(1.2);
    await settle();
    expect(pushed(t)).toBeGreaterThanOrEqual(16_000); // 换之前：照常收集（1 秒一块交给切段器）
    t.state.off = true; // YouTube 站内换了视频：网址先变
    await t.audio.feed(2);
    await settle();
    expect(pushed(t)).toBeLessThanOrEqual(1.2 * 16_000 + 200);
  });

  it('网址换成别的视频后：提前拿到的声音（来源 A / B）不交给切段器，切回来的段也不放进上传队列', async () => {
    const t = await start();
    cap = t.cap;
    t.cap.setLive(false);
    t.cap.pushAhead('a', t.cap.alloc(), 0, new Int16Array(16_000));
    t.link.seg(0, 16_000, 'a', 1);
    await settle();
    expect(t.sent).toHaveLength(1);
    t.state.off = true;
    t.cap.pushAhead('a', t.cap.alloc(), 16_000, new Int16Array(16_000));
    t.link.seg(16_000, 32_000, 'a', 2);
    await settle();
    expect(pushed(t, 'a')).toBe(16_000);
    expect(t.sent).toHaveLength(1);
  });

  it('换视频前已经放进上传队列、正在重试的那一段：换视频后照常传完', async () => {
    let calls = 0;
    const t = await start(() => (++calls === 1 ? { ok: false, retry: true } : { ok: true }));
    cap = t.cap;
    t.link.seg(0, 16_000);
    await settle();
    expect(t.sent).toHaveLength(0); // 第一次上传失败，等 1 秒重试
    t.state.off = true;
    await new Promise((r) => setTimeout(r, 1_200));
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].start_frame).toBe(0);
  });

  it('网址里还是这个视频：照常收集', async () => {
    const t = await start();
    cap = t.cap;
    await t.audio.feed(2.2);
    await settle();
    expect(pushed(t)).toBeGreaterThanOrEqual(2 * 16_000);
  });

  it('按段上传（ISS-181 S3）：后端说之后用 WAV 时告诉切段器改格式；隐藏页面意外关闭时手上没切回来的记缺口，随下一段报告', async () => {
    const t = await start(() => ({ ok: true, format: 'wav' }));
    cap = t.cap;
    t.link.seg(0, 32_000);
    await settle();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ start_frame: 0, end_frame: 32_000, format: 'opus', gap_ms: 0 });
    expect(t.link.formats).toEqual(['wav']);
    t.link.lost(1500);
    t.link.seg(64_000, 80_000, 'c', 5);
    await settle();
    expect(t.sent[1]).toMatchObject({ start_frame: 64_000, gap_ms: 1500 });
  });
});
