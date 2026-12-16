import { describe, expect, it } from 'vitest';
import { BUFFER_LIMIT_MS, Chunker, Outbox, Resampler, mixDown, sha256Hex, toBase64, beatEpoch, beatReport, leftVideo } from './model';

/** 一段的上传内容（ISS-181 S3：插件切好、编好的一段） */
const body = (seq: number, epoch = 0, source: 'a' | 'b' | 'c' = 'c') => ({ epoch, seq, source, start_frame: seq * 16000, end_frame: seq * 16000 + 16000, audio_start_frame: seq * 16000, format: 'opus' as const, audio: 'AAAA', sha256: 'x', anchors: [] });

describe('上传队列（F07.3）', () => {
  it('按顺序发送，送达后去掉', () => {
    const o = new Outbox();
    o.push(body(0), 1000);
    o.push(body(1), 1000);
    expect(o.peek()?.seq).toBe(0);
    o.shift();
    expect(o.peek()?.seq).toBe(1);
    expect(o.queuedMs).toBe(1000);
  });

  it('断网积压超过 30 秒：提示溢出；丢弃后缺口随下一包报告一次', () => {
    const o = new Outbox();
    let over = false;
    for (let i = 0; i <= BUFFER_LIMIT_MS / 1000; i++) over = o.push(body(i), 1000);
    expect(over).toBe(true);
    expect(o.drop()).toBe(31_000);
    expect(o.size).toBe(0);
    o.push(body(40, 1), 1000);
    expect(o.peek()).toMatchObject({ seq: 40, epoch: 1, gap_ms: 31_000 });
    o.shift();
    o.push(body(41, 1), 1000);
    expect(o.peek()?.gap_ms).toBe(0); // 已报告过，不重复
  });

  it('别处丢掉的声音（插件隐藏页面意外关闭，ISS-181 S3）：缺口随下一段报告一次；提前拿到的声音不算积压', () => {
    const o = new Outbox();
    o.addGap(1234.4);
    o.push(body(0), 1000);
    expect(o.peek()?.gap_ms).toBe(1234);
    for (let i = 1; i <= 40; i++) expect(o.push(body(i, 0, 'b'), 1000)).toBe(false);
  });

  it('30 秒以内不算溢出', () => {
    const o = new Outbox();
    let over = false;
    for (let i = 0; i < 30; i++) over = o.push(body(i), 1000);
    expect(over).toBe(false);
  });

  it('编码与校验值', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(toBase64(bytes)).toBe('AAEC+v8=');
    const big = new Uint8Array(100_000).map((_, i) => i % 256);
    const back = atob(toBase64(big));
    expect(back.length).toBe(big.length);
    expect([...back].every((ch, i) => ch.charCodeAt(0) === big[i])).toBe(true);
    expect(await sha256Hex(new Uint8Array(new TextEncoder().encode('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('重采样与按时间戳分包（S2b）', () => {
  const tone = (rate: number, hz: number, n: number, t0 = 0) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * (t0 + i)) / rate));
  const rms = (x: ArrayLike<number>) => Math.sqrt(Array.from(x).reduce((a, b) => a + b * b, 0) / x.length);

  it('48 kHz → 16 kHz：长度按比例、分块输入与一次输入结果一致、语音频段保留、高频被滤掉', () => {
    const x = tone(48000, 440, 48000);
    const whole = new Resampler(48000, 16000).push(x);
    expect(Math.abs(whole.length - 16000)).toBeLessThanOrEqual(1);
    const r = new Resampler(48000, 16000);
    const parts = [r.push(x.subarray(0, 480)), r.push(x.subarray(480, 20000)), r.push(x.subarray(20000))];
    const joined = Float32Array.from(parts.flatMap((p) => Array.from(p)));
    expect(joined.length).toBe(whole.length);
    expect(Math.max(...joined.map((v, i) => Math.abs(v - whole[i])))).toBeLessThan(1e-5);
    expect(rms(whole.subarray(100))).toBeGreaterThan(0.33); // 440 Hz 正弦 rms ≈ 0.354
    const high = new Resampler(48000, 16000).push(tone(48000, 12000, 48000));
    expect(rms(high.subarray(100))).toBeLessThan(0.05); // 12 kHz 超过 8 kHz：滤掉，不混成低频噪音
  });

  it('44.1 kHz 与升采样（字幕缓冲还原）也按比例', () => {
    expect(Math.abs(new Resampler(44100, 16000).push(tone(44100, 300, 44100)).length - 16000)).toBeLessThanOrEqual(1);
    expect(Math.abs(new Resampler(6000, 16000).push(tone(6000, 300, 6000)).length - 16000)).toBeLessThanOrEqual(3); // 末尾不足一个输入样本间隔的部分留到下一块
  });

  it('连续的声音帧号连续、约 1 秒一包；时间戳跳开时断开重新起算', () => {
    const got: [number, number][] = [];
    const c = new Chunker(48000, (start, pcm) => got.push([start, pcm.length]));
    let ts = 5_000_000; // 微秒
    for (let i = 0; i < 150; i++) {
      c.push(ts, tone(48000, 440, 480, i * 480));
      ts += 10_000;
    }
    expect(got[0]).toEqual([80_000, 16000]); // 5 秒 × 16000
    ts += 2_000_000; // 暂停 2 秒
    c.push(ts, tone(48000, 440, 480));
    c.flush();
    const [, , third] = got;
    expect(got[1][0]).toBe(96_000);
    expect(third[0]).toBe(Math.round((ts * 16000) / 1e6)); // 断开：按新时间戳起算
  });

  it('小于 20 毫秒的时间戳抖动不算断开', () => {
    const got: number[] = [];
    const c = new Chunker(48000, (start) => got.push(start));
    c.push(1_000_000, tone(48000, 440, 480));
    c.push(1_015_000, tone(48000, 440, 480)); // 应在 1_010_000，偏 5 毫秒
    c.cut();
    expect(got).toEqual([16000]);
  });

  it('快速播放录下的声音按倍速还原：1 秒录音 = 8 秒原声，帧号按原声计', () => {
    const got: [number, number][] = [];
    const c = new Chunker(48000, (start, pcm) => got.push([start, pcm.length]), 16000, 8);
    for (let i = 0; i < 100; i++) c.push(1_000_000 + i * 10_000, tone(48000, 2000, 480, i * 480));
    c.flush();
    const total = got.reduce((a, [, n]) => a + n, 0);
    expect(Math.abs(total - 8 * 16000)).toBeLessThanOrEqual(2);
    expect(got[0][0]).toBe(8 * 16000);
  });

  it('混成单声道', () => {
    expect(Array.from(mixDown([Float32Array.of(1, 0), Float32Array.of(0, 1)]))).toEqual([0.5, 0.5]);
  });
});

describe('录音的位置心跳（C4）', () => {
  const b = { jobId: 'job_1', positionMs: 12_000, rate: 1.5, at: 1_700_000_000_000 };

  it('带上读位置那一刻的时间（R-P2-21）；预读失败原因、等字幕照旧带上', () => {
    expect(beatReport(b, 'youtube:aaaaaaaaaaa', 'youtube:aaaaaaaaaaa')).toEqual({ type: 'vco.audio.beat', jobId: 'job_1', positionMs: 12_000, rate: 1.5, at: 1_700_000_000_000 });
    expect(beatReport({ ...b, prefetchFailure: 'timeout', waiting: true }, null, null)).toEqual({ type: 'vco.audio.beat', jobId: 'job_1', positionMs: 12_000, rate: 1.5, at: 1_700_000_000_000, prefetchFailure: 'timeout', waiting: true });
  });

  it('YouTube 网址里的视频已经不是正在录的这个（换视频后录音还没停）：不报（R-P2-20）', () => {
    expect(beatReport(b, 'youtube:bbbbbbbbbbb', 'youtube:aaaaaaaaaaa')).toBeNull();
    // 网址里取不到视频（X、YouTube 首页）或不是正在录的那个任务：照旧报
    expect(beatReport(b, null, 'x:123')).not.toBeNull();
    expect(beatReport(b, 'youtube:bbbbbbbbbbb', null)).not.toBeNull();
  });

  it('插件后台用心跳带来的时间作新旧标记；不合理时用收到时的时间（R-P2-21）', () => {
    const now = 1_700_000_005_000;
    expect(beatEpoch(1_700_000_000_000, now)).toBe(1_700_000_000_000); // 插件后台晚了 5 秒才处理：仍用读位置的时间
    expect(beatEpoch(1_700_000_000_000.6, now)).toBe(1_700_000_000_001);
    for (const bad of [undefined, null, 'x', Number.NaN, Infinity, -1, 0, now + 1]) expect(beatEpoch(bad, now)).toBe(now);
  });
});

describe('录音停止与不再收集用同一判断（C5 ISS-174，审查低-5）', () => {
  it('网址里换成别的视频、或网址里暂时没有视频编号（离开播放页、小窗播放）：算离开；还是这个视频：不算', () => {
    expect(leftVideo('youtube:bbbbbbbbbbb', 'youtube:aaaaaaaaaaa')).toBe(true);
    expect(leftVideo(null, 'youtube:aaaaaaaaaaa')).toBe(true);
    expect(leftVideo('youtube:aaaaaaaaaaa', 'youtube:aaaaaaaaaaa')).toBe(false);
  });
});
