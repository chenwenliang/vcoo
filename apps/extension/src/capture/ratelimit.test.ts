// ISS-200（PLAN-029-v1）：上传声音被判“过快”时按后端给的秒数再试；断网等仍 1 秒；停止录音后的 3 秒内仍每 1 秒再试（Q1 = A）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioCapture, retryWaitMs, type CaptureDeps, type SendResult } from './capture';
import type { SegmentBody } from '../segment/protocol';
import type { AudioRules } from '../segment/rules';
import type { ChunkBody } from './model';
import type { SegLink } from './seglink';

const RULES: AudioRules = { format: 'opus', bitrate: 24000, vad_on: 0.5, vad_off: 0.35, min_gap_s: 0.2, min_speech_s: 0.3, min_seg_s: 2, target_seg_s: 6, max_seg_s: 10, lead_keep_s: 0.1, idle_flush_s: 2.5, ahead_flush_s: 8, ahead_stall_s: 5, ahead_stall_window_s: 30, ahead_quiet_flush_s: 0.5 };
const LIMITED = (retryAfterS?: number): SendResult => ({ ok: false, retry: true, code: 'audio.rate_limited', ...(retryAfterS === undefined ? {} : { retryAfterS }) });

describe('重试前等多久', () => {
  it('上传过快：按后端给的秒数', () => {
    expect(retryWaitMs({ code: 'audio.rate_limited', retryAfterS: 5 })).toBe(5000);
    expect(retryWaitMs({ code: 'audio.rate_limited', retryAfterS: 2 })).toBe(2000);
    expect(retryWaitMs({ code: 'audio.rate_limited', retryAfterS: 1.5 })).toBe(1500);
  });
  it('上传过快、后端给的不足 1 秒：按 1 秒，不比改前更密（修订 1）', () => {
    for (const s of [0.999, 0.5, 1e-9]) expect(retryWaitMs({ code: 'audio.rate_limited', retryAfterS: s })).toBe(1000);
  });
  it('上传过快但后端没给秒数，或给的不是有效正数（含大到算不出的）：按 5 秒', () => {
    for (const s of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e308, '5' as unknown as number]) expect(retryWaitMs({ code: 'audio.rate_limited', retryAfterS: s })).toBe(5000);
  });
  it('断网、服务暂时不可用等：仍 1 秒（不看秒数）', () => {
    expect(retryWaitMs({})).toBe(1000);
    expect(retryWaitMs({ retryAfterS: 5 })).toBe(1000);
    expect(retryWaitMs({ code: 'service.unavailable', retryAfterS: 5 })).toBe(1000);
  });
});

describe('上传队列被拒后的重试时机', () => {
  function fakeVideo() {
    const v = new EventTarget() as EventTarget & Record<string, unknown>;
    Object.assign(v, { paused: false, ended: false, seeking: false, readyState: 4, playbackRate: 1, currentTime: 0, isConnected: true });
    const stream = { getAudioTracks: () => [{ clone: () => ({ stop: () => undefined }) }], addEventListener: () => undefined };
    v.captureStream = () => stream;
    return v as unknown as HTMLVideoElement;
  }

  /** answers：依次回答每次上传；用完后都收下。attempts：每次上传的时刻 */
  async function start(answers: SendResult[]) {
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal(
      'MediaStreamTrackProcessor',
      class {
        readable = { getReader: () => ({ read: () => new Promise(() => undefined), cancel: async () => undefined }) };
      },
    );
    const attempts: number[] = [];
    const ended: number[] = [];
    let onSeg: (b: SegmentBody) => void = () => undefined;
    const link = { push: () => undefined, position: () => undefined, setFormat: () => undefined, end: async () => undefined, close: () => undefined };
    const deps = {
      send: async (_job: string, _b: ChunkBody) => {
        attempts.push(Date.now());
        return answers.shift() ?? { ok: true };
      },
      end: () => void ended.push(Date.now()),
      beat: () => undefined,
      onState: () => undefined,
      isAd: () => false,
      offVideo: () => false,
      link: (_j: string, _r: AudioRules, s: (b: SegmentBody) => void) => ((onSeg = s), link as unknown as SegLink),
    } as CaptureDeps;
    const r = await AudioCapture.prepare(fakeVideo(), deps);
    if (!r.ok) throw new Error(r.reason);
    await r.capture.begin('job_1', RULES);
    cap = r.capture;
    const seg = (source: 'a' | 'c' = 'c') => onSeg({ epoch: 1, seq: 0, source, start_frame: 0, end_frame: 16_000, audio_start_frame: 0, format: 'opus', audio: 'AAAA', sha256: 'x', anchors: [{ f: 0, m: 0, r: 1 }] } as unknown as SegmentBody);
    return { cap: r.capture, attempts, ended, seg };
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const gaps = (t: number[]) => t.slice(1).map((x, i) => x - t[i]);
  let cap: AudioCapture | null = null;

  afterEach(async () => {
    await cap?.stop('user', false);
    cap = null;
    vi.unstubAllGlobals();
  });

  // 等待用真实时间，单项最长约 6 秒：明确给 15 秒超时（独立审查 M1：默认 5 秒余量太小）
  const LONG = 15_000;

  it('上传过快、后端给 1.5 秒：等 1.5 秒再试，不是 1 秒（提前拿到的声音，来源 a）', async () => {
    const t = await start([LIMITED(1.5)]);
    t.seg('a');
    await sleep(1200);
    expect(t.attempts).toHaveLength(1); // 改前：1 秒后已经再试
    await sleep(800);
    expect(t.attempts).toHaveLength(2);
    expect(gaps(t.attempts)[0]).toBeGreaterThanOrEqual(1450);
    expect(gaps(t.attempts)[0]).toBeLessThan(1900);
  }, LONG);

  it('上传过快、后端给 2 秒：连续两次被拒，每次都等满 2 秒才再试（边看边录，来源 c）', async () => {
    const t = await start([LIMITED(2), LIMITED(2)]);
    t.seg();
    await sleep(1500);
    expect(t.attempts).toHaveLength(1); // 改前：1 秒后已经再试
    await sleep(3200);
    expect(t.attempts).toHaveLength(3);
    for (const g of gaps(t.attempts)) {
      expect(g).toBeGreaterThanOrEqual(1950);
      expect(g).toBeLessThan(2600);
    }
  }, LONG);

  it('断网（插件后台没给错误码）：仍是 1 秒后再试', async () => {
    const t = await start([{ ok: false, retry: true }]);
    t.seg();
    await sleep(1500);
    expect(t.attempts).toHaveLength(2);
    expect(gaps(t.attempts)[0]).toBeGreaterThanOrEqual(950);
    expect(gaps(t.attempts)[0]).toBeLessThan(1400);
  }, LONG);

  it('正在等 5 秒时任务已结束：1 秒内不再等，不再重试，也不通知采集结束（独立审查 L4）', async () => {
    const t = await start([LIMITED(5)]);
    t.seg();
    await sleep(200);
    t.cap.setJobStatus('completed');
    await sleep(2000);
    expect(t.attempts).toHaveLength(1);
    expect(t.ended).toHaveLength(0);
  }, LONG);

  it('正在等 5 秒时任务转为“需要处理”：等满 5 秒再试，得到“不收”后暂停上传、不再重试（独立审查 L4）', async () => {
    const t = await start([LIMITED(5), { ok: false, retry: false, code: 'audio.not_accepting', status: 'blocked_configuration' }]);
    t.seg();
    await sleep(200);
    t.cap.setJobStatus('blocked_configuration');
    await sleep(4300);
    expect(t.attempts).toHaveLength(1);
    await sleep(1500);
    expect(t.attempts).toHaveLength(2);
    expect(gaps(t.attempts)[0]).toBeGreaterThanOrEqual(4950);
    await sleep(1500); // 得到“不收”之后确实不再重试（复核低项）
    expect(t.attempts).toHaveLength(2);
    expect(t.ended).toHaveLength(0);
  }, LONG);

  it('正在等 5 秒时停止录音：最多 1 秒内就再试，送上去后再通知采集结束（Q1 = A）', async () => {
    const t = await start([LIMITED(5)]);
    t.seg();
    await sleep(200);
    const stopAt = Date.now();
    const stopping = t.cap.stop('user', true);
    await stopping;
    expect(t.attempts).toHaveLength(2);
    expect(t.attempts[1] - stopAt).toBeLessThan(1300);
    expect(t.ended).toHaveLength(1);
    expect(t.ended[0]).toBeGreaterThanOrEqual(t.attempts[1]);
  }, LONG);

  it('停止录音后的 3 秒内一直被判过快：照旧每 1 秒再试，3 秒用完就通知采集结束（Q1 = A）', async () => {
    const t = await start(Array.from({ length: 10 }, () => LIMITED(5)));
    const stopAt = Date.now();
    const stopping = t.cap.stop('user', true);
    t.seg(); // 停止时切段器交回的最后一段
    await stopping;
    await sleep(1200); // 等上传队列醒来看到时间已过
    expect(t.attempts.length).toBeGreaterThanOrEqual(3);
    for (const g of gaps(t.attempts)) expect(g).toBeLessThan(1400);
    expect(t.attempts.at(-1)! - stopAt).toBeLessThan(3600);
    expect(t.ended).toHaveLength(1);
    expect(t.ended[0] - stopAt).toBeLessThan(3600);
  }, LONG);
});
